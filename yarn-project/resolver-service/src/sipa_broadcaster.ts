import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { type AztecNode, waitForNode } from '@aztec-labs/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import {
  DepositSubsidyAbi,
  OxidePortalAbi,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  computeSIPAAddress,
  depositPayoutTokenFor,
  encodeDepositIntentData,
  isContractDeployed,
  readForwardingTableRow,
  readSIPAFactoryTable,
} from '@oxide/l1-contracts';
import type { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { broadcastL1Operation, registerBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import { notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  type PublicClient,
  keccak256,
} from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';
import { type SipaGeneration, mergeGenerations } from './sipa_generations.js';

export interface SipaBroadcasterDeps {
  publicClient: PublicClient;
  /** The deposit SIPA factory that the gateway predicts new addresses from. */
  depositSIPAFactory: EthAddress;
  /** Get the implementation of the deposit factory. */
  depositSIPAImplementationFor: () => Promise<EthAddress>;
  /**
   * The SIPA generations that the deployment manifest lists, current and earlier. With `refresh`, read the manifest
   * again unless the copy is recent. Absent when the resolver has no manifest: it then sweeps only the addresses of the
   * configured factory.
   */
  manifestGenerations?: (chainId: bigint, refresh: boolean) => Promise<SipaGeneration[]>;
}

/** The immutables of a deposit subsidy that decide which tokens it can sweep. */
interface SubsidyBinding {
  token: EthAddress;
  portal: EthAddress;
}

/** A funded token of a SIPA, its payout token, and the portal that the forwarding table routes it to. */
interface RoutedToken {
  token: EthAddress;
  /** See `depositPayoutTokenFor`. The SIPA routes this token, so the forwarding table and the subsidy are keyed by it. */
  payoutToken: EthAddress;
  portal: EthAddress;
}

/**
 * Tag every notification with a secret from the resolver and recipient address keys. The default handshake announces
 * the recipient in a log tagged with the recipient address, in the same transaction as the sweep, so it links the
 * SIPA to the recipient in public. Recipients find these notifications only after they register the resolver L2
 * address as a sender.
 */
const addressDerivedTagging = () => Promise.resolve({ type: 'address-derived' as const });

/** Broadcasts a funded SIPA to L2 such that both the relayers and the recipient are able to find it. */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private initPromise?: Promise<{
    wallet: EmbeddedWallet;
    from: AztecAddress;
    node: AztecNode;
    broadcaster: BroadcasterContract;
  }>;
  private readonly subsidyBindings = new Map<string, SubsidyBinding | undefined>();
  /** Whether a subsidy lists a factory, keyed by subsidy and factory. A listing is add-only. */
  private readonly listedFactories = new Map<string, boolean>();
  private readonly generations = new Map<string, SipaGeneration>();
  /** The forwarding table of each deposit factory. A factory pins its table. */
  private readonly factoryTables = new Map<string, Promise<Address>>();
  private readonly l2Tokens = new Map<string, OxideTokenContract>();

  constructor(
    private readonly config: SipaBroadcasterConfig,
    private readonly deps: SipaBroadcasterDeps,
  ) {}

  async #init() {
    const node = createNodeClient({ url: this.config.aztecNodeUrl, apiKey: this.config.aztecNodeApiKey });
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, {
      ephemeral: true,
      pxe: { proverEnabled: info.realProofs, hooks: { resolveTaggingSecretStrategy: addressDerivedTagging } },
    });

    const accountSecret = Fr.fromString(this.config.accountSecret);
    const account = await wallet.createSchnorrAccount(
      accountSecret,
      Fr.fromString(this.config.accountSalt),
      deriveSchnorrSigningKey(accountSecret),
    );

    // The resolver cutover deploys the account and bridges it fee juice; the service never does.
    const { initializationStatus } = await wallet.getContractMetadata(account.address);
    if (initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      throw new Error(`resolver L2 account ${account.address} is not deployed — run the resolver cutover first`);
    }

    const broadcaster = await registerBroadcaster(node, wallet, this.config.broadcasterAddress);
    return { wallet, from: account.address, node, broadcaster };
  }

  #context() {
    return (this.initPromise ??= this.#init());
  }

  /** Fee-juice balance of the broadcast account, in base units. Initializes the wallet on first call. */
  async feeJuiceBalance(): Promise<bigint> {
    const { from, node } = await this.#context();
    return getFeeJuiceBalance(from, node);
  }

  /**
   * Send the recipient event and one sweep per funded token in one L2 transaction. Each sweep uses the factory and the
   * deposit implementation that the SIPA address is derived from, and a deposit subsidy that serves that factory for
   * its payout token. The recipient gets one event on the L2 token of each portal that a sweep reaches.
   */
  async broadcast(record: ResolutionRecord, tokens: EthAddress[]): Promise<TxHash> {
    const chainId = BigInt(await this.deps.publicClient.getChainId());
    const intentData = encodeDepositIntentData(record.recipientCommitment);
    const intentHash = keccak256(intentData);
    const generation = await this.#generationOf(record, intentHash, chainId);
    const { routed, forwardingTable } = await this.#route(record.sipa, generation, tokens, chainId);
    if (routed.length === 0) {
      throw new Error(`sipa ${record.sipa} has no funded token that forwarding table ${forwardingTable} lists`);
    }
    const subsidies = await this.#depositSubsidies(generation, routed, chainId);
    const { wallet, from, broadcaster } = await this.#context();
    const portals = [...new Map(routed.map(({ portal }) => [portal.toString().toLowerCase(), portal])).values()];
    const [deployed, l2Tokens] = await Promise.all([
      isContractDeployed(this.deps.publicClient, record.sipa.toString() as Address),
      Promise.all(portals.map(portal => this.#l2TokenFor(portal))),
    ]);
    // A factory deploys only its own implementation, so a subsidy deploys the SIPA of any factory that it lists.
    const sweepOperation = (route: RoutedToken, depositSubsidy: EthAddress | undefined) => {
      const { token, payoutToken } = route;
      const sweep = {
        sipa: record.sipa.toString() as Address,
        sweepArgs: {
          token: token.toString() as Address,
          relayer: this.config.operationExecutor.toString() as Address,
          intentData,
          proofs: '0x' as const,
        },
        depositSubsidy: depositSubsidy?.toString() as Address | undefined,
        payoutToken: payoutToken.toString() as Address,
        // The watcher has already found funds in the SIPA, so the condition fires on the relayer's first balance read.
        // After a reverting simulation, the relayer reads the balance again, and drops the sweep if the SIPA is empty.
        // TODO(spyros): Change back to `Immediate`, which costs relayers no balance read: OX-1843
        condition: L1OperationCondition.balance(token, record.sipa),
      };
      return deployed
        ? buildSipaSweepOperation(sweep)
        : buildSipaDeployAndSweepOperation({
            ...sweep,
            sipaFactory: generation.depositSIPAFactory.toString() as Address,
            deployArgs: {
              implementation: generation.depositImplementation.toString() as Address,
              intentHash,
              recoveryCommitment: record.recoveryCommitment,
              resweepable: true,
            },
          });
    };

    const recipient = AztecAddress.fromStringUnsafe(record.recipientL2Address);
    const event = {
      sharedSecretSalt: Fr.fromString(record.sharedSecretSalt),
      // CCIP resolutions always produce resweepable SIPAs.
      resweepable: true,
      intentHash,
    };
    const calls = [
      ...l2Tokens.map(l2Token => notifySipaRecipient(l2Token, recipient, event)),
      ...routed.map((route, index) => broadcastL1Operation(broadcaster, sweepOperation(route, subsidies[index]))),
    ];
    const { receipt } = await new BatchCall(wallet, calls).send({ from });
    this.log.info(`broadcast sipa ${record.sipa} (${routed.length} token${routed.length === 1 ? '' : 's'})`);
    return receipt.txHash;
  }

  /**
   * The generation that the SIPA address is derived from: the configured factory with its current implementation and
   * subsidies first, then the generations of the manifest. The address is computed locally, so each generation costs
   * no call. When no generation matches, reads the manifest again, because the deployer publishes a new generation after
   * it deploys it. Never falls back to the current generation: a sweep with the wrong generation deploys another address
   * or reverts.
   */
  async #generationOf(record: ResolutionRecord, intentHash: Hex, chainId: bigint): Promise<SipaGeneration> {
    const current = await this.#currentGeneration();
    const all = async (refresh: boolean) =>
      mergeGenerations(
        current,
        this.deps.manifestGenerations ? await this.deps.manifestGenerations(chainId, refresh) : [],
      );
    const key = addressKey(record.sipa);
    const known = this.generations.get(key);
    if (known) {
      // The subsidies of a generation can change, so take them from the current lists.
      const generations = known.depositSIPAFactory.equals(this.deps.depositSIPAFactory) ? current : await all(false);
      return generations.find(generation => sameGeneration(generation, known)) ?? known;
    }
    const args = { intentHash, recoveryCommitment: record.recoveryCommitment, resweepable: true };
    const find = (generations: SipaGeneration[]) =>
      generations.find(generation =>
        EthAddress.fromString(
          computeSIPAAddress(generation.depositSIPAFactory.toString() as Address, {
            ...args,
            implementation: generation.depositImplementation.toString() as Address,
          }),
        ).equals(record.sipa),
      );

    let generations = current;
    let generation = find(generations);
    if (!generation && this.deps.manifestGenerations) {
      generations = await all(false);
      generation = find(generations);
      if (!generation) {
        generations = await all(true);
        generation = find(generations);
      }
    }
    if (!generation) {
      throw new Error(`sipa ${record.sipa} matches no known SIPA generation (${generations.length} tried)`);
    }
    if (this.generations.size >= 10_000) {
      this.generations.clear();
    }
    this.generations.set(key, generation);
    return generation;
  }

  /** The configured deposit factory with its implementation and the configured subsidies. */
  async #currentGeneration(): Promise<SipaGeneration[]> {
    try {
      const depositImplementation = await this.deps.depositSIPAImplementationFor();
      return [
        {
          depositSIPAFactory: this.deps.depositSIPAFactory,
          depositImplementation,
          depositSubsidies: [...this.config.depositSubsidies.values()],
        },
      ];
    } catch (err) {
      // An address of an earlier generation can still match.
      this.log.warn(`no current deposit implementation: ${String(err)}`);
      return [];
    }
  }

  /**
   * The deposit subsidy of each routed token, or undefined for a sweep without one. A subsidy of the generation fits a
   * token when the chain shows that it serves the factory, the payout token and the portal of the sweep. When a
   * token has no fitting subsidy, the manifest subsidies of the same generation are tried too: a later deployment can
   * keep the factory and the implementation but serve the token through a new portal, and only the manifest lists the
   * subsidy of the earlier portal. When a subsidy is bound to the factory and the payout token but none serves the
   * portal, a subsidy is missing from the config and the manifest, so this fails.
   */
  async #depositSubsidies(
    generation: SipaGeneration,
    routed: RoutedToken[],
    chainId: bigint,
  ): Promise<(EthAddress | undefined)[]> {
    let picks = await this.#pickSubsidies(generation, routed);
    if (picks.some(pick => !pick.subsidy) && this.deps.manifestGenerations) {
      const listed = await this.deps.manifestGenerations(chainId, false);
      const widened = mergeGenerations([generation], listed).find(candidate => sameGeneration(candidate, generation))!;
      picks = await this.#pickSubsidies(widened, routed);
    }
    return picks.map(({ subsidy, servedPortals }, index) => {
      const { payoutToken, portal } = routed[index];
      if (!subsidy && servedPortals.length > 0) {
        throw new Error(
          `the deposit subsidies of ${payoutToken} for factory ${generation.depositSIPAFactory} serve portals ` +
            `${servedPortals.join(', ')}, not ${portal}`,
        );
      }
      return subsidy;
    });
  }

  /** For each routed token, the subsidy that fits it, and the portals of the subsidies that serve its factory and token. */
  async #pickSubsidies(
    generation: SipaGeneration,
    routed: RoutedToken[],
  ): Promise<{ subsidy?: EthAddress; servedPortals: EthAddress[] }[]> {
    const subsidies = generation.depositSubsidies;
    const bindings = await Promise.all(subsidies.map(subsidy => this.#bindingOf(subsidy)));
    const serves = await Promise.all(
      subsidies.map((subsidy, index) => this.#servesFactory(subsidy, bindings[index], generation)),
    );
    const bound = subsidies.flatMap((subsidy, index) => {
      const binding = bindings[index];
      return binding && serves[index] ? [{ subsidy, ...binding }] : [];
    });
    return routed.map(({ payoutToken, portal }) => {
      const sameBridge = bound.filter(({ token }) => token.equals(payoutToken));
      return {
        subsidy: sameBridge.find(binding => binding.portal.equals(portal))?.subsidy,
        servedPortals: sameBridge.map(binding => binding.portal),
      };
    });
  }

  /**
   * True when `subsidy` serves the factory of `generation`: it serves each factory that it lists.
   */
  async #servesFactory(
    subsidy: EthAddress,
    binding: SubsidyBinding | undefined,
    generation: SipaGeneration,
  ): Promise<boolean> {
    if (!binding) {
      return false;
    }
    const key = `${addressKey(subsidy)}:${addressKey(generation.depositSIPAFactory)}`;
    if (this.listedFactories.get(key)) {
      return true;
    }
    const ceiling = await unlessReverted(
      this.deps.publicClient.readContract({
        address: subsidy.toString() as Address,
        abi: DepositSubsidyAbi,
        functionName: '$sweepGasCeilings',
        args: [generation.depositSIPAFactory.toString() as Address],
      }) as Promise<readonly [boolean, bigint]>,
    );
    const listed = ceiling?.[0] ?? false;
    if (listed) {
      this.listedFactories.set(key, true);
    }
    return listed;
  }

  /**
   * Read the immutables of a deposit subsidy once, then reuse them. Undefined for an address that does not answer as a
   * deposit subsidy. A failed read for another reason fails.
   */
  async #bindingOf(subsidy: EthAddress): Promise<SubsidyBinding | undefined> {
    const key = addressKey(subsidy);
    if (this.subsidyBindings.has(key)) {
      return this.subsidyBindings.get(key);
    }
    const address = subsidy.toString() as Address;
    const read = (functionName: 'TOKEN' | 'PORTAL') =>
      unlessReverted(
        this.deps.publicClient.readContract({ address, abi: DepositSubsidyAbi, functionName }) as Promise<string>,
      );
    const [token, portal] = await Promise.all([read('TOKEN'), read('PORTAL')]);
    const binding =
      token && portal ? { token: EthAddress.fromString(token), portal: EthAddress.fromString(portal) } : undefined;
    if (!binding) {
      this.log.warn(`${subsidy} does not answer as a deposit subsidy; no sweep uses it`);
    }
    this.subsidyBindings.set(key, binding);
    return binding;
  }

  /**
   * The portal of each token for a deposit, from the forwarding table of the deposit factory of `generation`. The SIPA
   * swaps some tokens before it reads the table, so the table row is the row of the payout token. A token whose payout
   * token the table does not list is left out: its sweep reverts.
   */
  async #route(
    sipa: EthAddress,
    generation: SipaGeneration,
    tokens: EthAddress[],
    chainId: bigint,
  ): Promise<{ routed: RoutedToken[]; forwardingTable: Address }> {
    const payoutTokens = tokens.map(token => depositPayoutTokenFor(chainId, token));
    const table = await this.#tableOf(generation.depositSIPAFactory);
    const rows = await Promise.all(
      payoutTokens.map(payoutToken =>
        readForwardingTableRow(
          this.deps.publicClient,
          table,
          payoutToken.toString() as Address,
          generation.depositSIPAFactory.toString() as Address,
        ),
      ),
    );
    const routed: RoutedToken[] = [];
    tokens.forEach((token, index) => {
      const payoutToken = payoutTokens[index];
      const row = rows[index];
      if (row) {
        routed.push({ token, payoutToken, portal: EthAddress.fromString(row.portal) });
      } else {
        this.log.warn(`forwarding table ${table} lists no deposit of ${payoutToken}; sipa ${sipa} keeps ${token}`);
      }
    });
    return { routed, forwardingTable: table };
  }

  /** Read the forwarding table of `factory` once, then reuse it. A failed read is not kept. */
  #tableOf(factory: EthAddress): Promise<Address> {
    const key = addressKey(factory);
    let table = this.factoryTables.get(key);
    if (!table) {
      table = readSIPAFactoryTable(this.deps.publicClient, factory.toString() as Address);
      this.factoryTables.set(key, table);
      table.catch(() => this.factoryTables.delete(key));
    }
    return table;
  }

  /** Read and register each portal's L2 token on first use, then reuse it. */
  async #l2TokenFor(portal: EthAddress): Promise<OxideTokenContract> {
    const key = portal.toString().toLowerCase();
    const cached = this.l2Tokens.get(key);
    if (cached) {
      return cached;
    }
    const l2Token = await this.deps.publicClient.readContract({
      address: portal.toString() as Address,
      abi: OxidePortalAbi,
      functionName: 'L2_TOKEN',
    });
    const { node, wallet } = await this.#context();
    const address = AztecAddress.fromStringUnsafe(l2Token);
    const instance = await node.getContract(address);
    if (!instance) {
      throw new Error(`L2 token of portal ${portal} not found at ${address}`);
    }
    await wallet.registerContract(instance, OxideTokenContract.artifact);
    const token = OxideTokenContract.at(address, wallet);
    this.l2Tokens.set(key, token);
    return token;
  }
}

function addressKey(address: EthAddress): string {
  return address.toString().toLowerCase();
}

/** The result of a contract read, or undefined when the contract reverts or has no code. A transport error fails. */
async function unlessReverted<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (err) {
    if (
      err instanceof BaseError &&
      err.walk(
        cause => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError,
      )
    ) {
      return undefined;
    }
    throw err;
  }
}

function sameGeneration(a: SipaGeneration, b: SipaGeneration): boolean {
  return a.depositSIPAFactory.equals(b.depositSIPAFactory) && a.depositImplementation.equals(b.depositImplementation);
}
