import { AztecAddress } from '@aztec/aztec.js/addresses';
import { BatchCall, type ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { type AztecNode, waitForNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { TxHash } from '@aztec/stdlib/tx';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import {
  DepositSubsidyAbi,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  depositPayoutTokenFor,
  encodeDepositIntentData,
  isContractDeployed,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { broadcastL1Operation, broadcastSipa } from '@oxide/oxide-client/broadcaster.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, keccak256 } from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

export interface SipaBroadcasterDeps {
  publicClient: PublicClient;
  sipaFactory: EthAddress;
  /** The deposit implementation serving a portal. Per portal, because the implementation is what fixes the portal a
   *  clone settles into, so a record must be broadcast against its own portal's. */
  depositSIPAImplementationFor: (portal: EthAddress) => Promise<EthAddress>;
}

/** Broadcasts a funded SIPA to L2 such that both the relayers and the recipient are able to find it. */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private wallet?: EmbeddedWallet;
  private account?: AccountManager;
  private node?: AztecNode;
  private initPromise?: Promise<void>;
  private chainIdPromise?: Promise<bigint>;
  /** Portals the configured deposit subsidy was checked against, so the read happens once per portal. */
  private readonly checkedPortals = new Set<string>();

  constructor(
    private readonly config: SipaBroadcasterConfig,
    private readonly deps: SipaBroadcasterDeps,
  ) {}

  async #init(): Promise<void> {
    const node = createNodeClient({ url: this.config.aztecNodeUrl, apiKey: this.config.aztecNodeApiKey });
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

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

    // Register the Broadcaster contract in resolver's wallet.
    const broadcasterInstance = await node.getContract(this.config.broadcasterAddress);
    if (!broadcasterInstance) {
      throw new Error(`Broadcaster not registered at ${this.config.broadcasterAddress}`);
    }
    await wallet.registerContract(broadcasterInstance, BroadcasterContract.artifact);

    this.wallet = wallet;
    this.account = account;
    this.node = node;
  }

  #ensureInit(): Promise<void> {
    return (this.initPromise ??= this.#init());
  }

  /** Fee-juice balance of the broadcast account, in base units. Initializes the wallet on first call. */
  async feeJuiceBalance(): Promise<bigint> {
    await this.#ensureInit();
    return getFeeJuiceBalance(this.account!.address, this.node!);
  }

  /**
   * The recipient's note plus one sweep operation per funded token, in one L2 tx. Returns the L2 tx hash so the
   * watcher can later prune the record once the tx finalizes.
   */
  async broadcast(record: ResolutionRecord, tokens: EthAddress[]): Promise<TxHash> {
    await this.#ensureInit();
    const txHash = await this.#send(await this.#buildInteractions(record, tokens));
    this.log.info(`broadcast sipa ${record.sipa} (${tokens.length} token${tokens.length === 1 ? '' : 's'})`);
    return txHash;
  }

  async #send(interactions: ContractFunctionInteraction[]): Promise<TxHash> {
    const from = this.account!.address;
    const interaction = interactions.length === 1 ? interactions[0] : new BatchCall(this.wallet!, interactions);
    const { receipt } = await interaction.send({ from });
    return receipt.txHash;
  }

  /**
   * The calls that make up the broadcast: one sweep operation per funded token, the first of them carried by
   * `broadcast_sipa` together with the recipient's note, the rest broadcast on their own. The intent has no proofs
   * and is rebuilt from the record: the funded SIPA committed to the beneficiary of its resolution, not the current one.
   */
  async #buildInteractions(record: ResolutionRecord, tokens: EthAddress[]): Promise<ContractFunctionInteraction[]> {
    if (tokens.length === 0) {
      throw new Error(`sipa ${record.sipa} has no funded token to broadcast`);
    }
    const intentData = encodeDepositIntentData({
      recipientCommitment: record.recipientCommitment,
      fpcBeneficiary: record.fpcBeneficiary.toString() as Address,
    });
    const [implementation, deployed, chainId, depositSubsidy] = await Promise.all([
      this.deps.depositSIPAImplementationFor(record.portal),
      isContractDeployed(this.deps.publicClient, record.sipa.toString() as Address),
      this.#chainId(),
      this.#depositSubsidyFor(record.portal),
    ]);
    const sweepOperation = (token: EthAddress) => {
      const sweep = {
        sipa: record.sipa.toString() as Address,
        sweepArgs: {
          token: token.toString() as Address,
          relayer: this.config.operationExecutor.toString() as Address,
          intentData,
          proofs: '0x' as const,
        },
        depositSubsidy: depositSubsidy?.toString() as Address | undefined,
        payoutToken: depositPayoutTokenFor(chainId, token).toString() as Address,
        // The resolver broadcasts a SIPA only after it sees the deposit land, so the sweep is ready the moment
        // the relayer discovers the operation.
        condition: L1OperationCondition.immediate(),
      };
      return deployed
        ? buildSipaSweepOperation(sweep)
        : buildSipaDeployAndSweepOperation({
            ...sweep,
            sipaFactory: this.deps.sipaFactory.toString() as Address,
            deployArgs: {
              implementation: implementation.toString() as Address,
              intentHash: keccak256(intentData),
              recoveryCommitment: record.recoveryCommitment,
              rollupVersion: record.rollupVersion,
              resweepable: true,
            },
          });
    };

    const broadcaster = BroadcasterContract.at(this.config.broadcasterAddress, this.wallet!);
    const note = {
      recipient: AztecAddress.fromStringUnsafe(record.recipientL2Address),
      sharedSecretSalt: Fr.fromString(record.sharedSecretSalt),
      // CCIP resolutions always produce resweepable SIPAs.
      resweepable: true,
      intentHash: keccak256(intentData),
    };
    const [first, ...rest] = tokens;
    return [
      broadcastSipa(broadcaster, note, sweepOperation(first)),
      ...rest.map(token => broadcastL1Operation(broadcaster, sweepOperation(token))),
    ];
  }

  #chainId(): Promise<bigint> {
    return (this.chainIdPromise ??= this.deps.publicClient.getChainId().then(BigInt));
  }

  /**
   * The configured deposit subsidy, once it is known to serve `portal`. `sweepForSubsidy` refuses a SIPA of another
   * portal, so a mismatch would broadcast a sweep no relayer can execute; refusing here keeps the record funded and
   * visible until the resolver is cut over to the portal's own deposit subsidy.
   */
  async #depositSubsidyFor(portal: EthAddress): Promise<EthAddress | undefined> {
    const depositSubsidy = this.config.depositSubsidy;
    if (!depositSubsidy) {
      return undefined;
    }
    const key = portal.toString().toLowerCase();
    if (!this.checkedPortals.has(key)) {
      const served = await this.deps.publicClient.readContract({
        address: depositSubsidy.toString() as Address,
        abi: DepositSubsidyAbi,
        functionName: 'PORTAL',
      });
      if (served.toLowerCase() !== key) {
        throw new Error(`deposit subsidy ${depositSubsidy} serves portal ${served}, not ${portal}`);
      }
      this.checkedPortals.add(key);
    }
    return depositSubsidy;
  }
}
