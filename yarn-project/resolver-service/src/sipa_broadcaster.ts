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
  SipaIntent,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  depositPayoutTokenFor,
  encodeDepositIntentData,
  isContractDeployed,
  readForwardingTableRow,
} from '@oxide/l1-contracts';
import type { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { broadcastL1Operation, registerBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import { notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, keccak256 } from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

export interface SipaBroadcasterDeps {
  publicClient: PublicClient;
  sipaFactory: EthAddress;
  /** Get the deposit implementation that the factory uses now. */
  depositSIPAImplementationFor: () => Promise<EthAddress>;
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
  private readonly subsidyPortals = new Map<string, EthAddress>();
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
   * Send the recipient event and one sweep per funded token in one L2 transaction. Each sweep goes through the
   * deposit subsidy of its payout token. The recipient gets one event on the L2 token of each portal that a sweep
   * reaches.
   */
  async broadcast(record: ResolutionRecord, tokens: EthAddress[]): Promise<TxHash> {
    const forwardingTable = record.forwardingTable;
    if (!forwardingTable) {
      throw new Error(`sipa ${record.sipa} has no forwarding table; it predates the table and needs a recovery`);
    }
    const chainId = BigInt(await this.deps.publicClient.getChainId());
    const routed = await this.#route(record.sipa, forwardingTable, tokens, chainId);
    if (routed.length === 0) {
      throw new Error(`sipa ${record.sipa} has no funded token that forwarding table ${forwardingTable} lists`);
    }
    await Promise.all(routed.map(route => this.#checkDepositSubsidy(route)));
    const { wallet, from, broadcaster } = await this.#context();
    const intentData = encodeDepositIntentData(record.recipientCommitment);
    const intentHash = keccak256(intentData);
    const portals = [...new Map(routed.map(({ portal }) => [portal.toString().toLowerCase(), portal])).values()];
    const [implementation, deployed, l2Tokens] = await Promise.all([
      this.deps.depositSIPAImplementationFor(),
      isContractDeployed(this.deps.publicClient, record.sipa.toString() as Address),
      Promise.all(portals.map(portal => this.#l2TokenFor(portal))),
    ]);
    const sweepOperation = ({ token, payoutToken }: RoutedToken) => {
      const sweep = {
        sipa: record.sipa.toString() as Address,
        sweepArgs: {
          token: token.toString() as Address,
          relayer: this.config.operationExecutor.toString() as Address,
          intentData,
          proofs: '0x' as const,
        },
        depositSubsidy: this.#depositSubsidyFor(payoutToken)?.toString() as Address | undefined,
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
            sipaFactory: this.deps.sipaFactory.toString() as Address,
            intent: SipaIntent.Deposit,
            deployArgs: {
              implementation: implementation.toString() as Address,
              intentHash,
              recoveryCommitment: record.recoveryCommitment,
              rollupVersion: record.rollupVersion,
              resweepable: true,
              forwardingTable: forwardingTable.toString() as Address,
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
      ...routed.map(route => broadcastL1Operation(broadcaster, sweepOperation(route))),
    ];
    const { receipt } = await new BatchCall(wallet, calls).send({ from });
    this.log.info(`broadcast sipa ${record.sipa} (${routed.length} token${routed.length === 1 ? '' : 's'})`);
    return receipt.txHash;
  }

  /**
   * The portal of each token for a deposit. The SIPA swaps some tokens before it reads the table, so the table row is
   * the row of the payout token. A token whose payout token the table does not list is left out: its sweep reverts.
   */
  async #route(
    sipa: EthAddress,
    forwardingTable: EthAddress,
    tokens: EthAddress[],
    chainId: bigint,
  ): Promise<RoutedToken[]> {
    const payoutTokens = tokens.map(token => depositPayoutTokenFor(chainId, token));
    const rows = await Promise.all(
      payoutTokens.map(payoutToken =>
        readForwardingTableRow(
          this.deps.publicClient,
          forwardingTable.toString() as Address,
          payoutToken.toString() as Address,
          SipaIntent.Deposit,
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
        this.log.warn(
          `forwarding table ${forwardingTable} lists no deposit of ${payoutToken}; sipa ${sipa} keeps ${token}`,
        );
      }
    });
    return routed;
  }

  #depositSubsidyFor(token: EthAddress): EthAddress | undefined {
    return this.config.depositSubsidies.get(token.toString().toLowerCase());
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

  /** Reject a token's subsidy for another portal: its sweep would revert on L1. */
  async #checkDepositSubsidy({ payoutToken, portal }: RoutedToken): Promise<void> {
    const depositSubsidy = this.#depositSubsidyFor(payoutToken);
    if (!depositSubsidy) {
      return;
    }
    const key = depositSubsidy.toString().toLowerCase();
    let subsidyPortal = this.subsidyPortals.get(key);
    if (!subsidyPortal) {
      subsidyPortal = EthAddress.fromString(
        await this.deps.publicClient.readContract({
          address: depositSubsidy.toString() as Address,
          abi: DepositSubsidyAbi,
          functionName: 'PORTAL',
        }),
      );
      this.subsidyPortals.set(key, subsidyPortal);
    }
    if (!subsidyPortal.equals(portal)) {
      throw new Error(
        `deposit subsidy ${depositSubsidy} of ${payoutToken} serves portal ${subsidyPortal}, not ${portal}`,
      );
    }
  }
}
