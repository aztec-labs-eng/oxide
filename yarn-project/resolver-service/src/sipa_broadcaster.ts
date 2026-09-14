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
  DepositSubsidyManagerAbi,
  buildSipaSweepOperation,
  depositPayoutTokenFor,
  encodeDepositIntentData,
  isContractDeployed,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { broadcastL1Operation, broadcastSipa } from '@oxide/oxide-client/broadcaster.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, keccak256 } from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

export interface SipaBroadcasterDeps {
  publicClient: PublicClient;
  /** SIPAFactory the deploy-and-sweep bundle deploys an undeployed SIPA through. */
  sipaFactory: EthAddress;
  /** The deposit implementation serving a deposit pool. Per pool, because the implementation is what fixes the
   *  pool a clone settles into, so a record must be broadcast against its own pool's. */
  depositSIPAImplementationFor: (depositPool: EthAddress) => Promise<EthAddress>;
}

/**
 * Broadcasts a funded SIPA to L2 as an L1 operation relayers execute through the `OperationExecutor`: the
 * recipient gets its `SIPANote`, relayers get `(target, payoutToken, calldata)` that deploys (when needed) and
 * sweeps the SIPA with the executor as the paid relayer, one operation per funded token. Every broadcast is paid
 * from the resolver account's own fee-juice balance, bridged by the cutover.
 */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private wallet?: EmbeddedWallet;
  private account?: AccountManager;
  private node?: AztecNode;
  private initPromise?: Promise<void>;
  private chainIdPromise?: Promise<bigint>;
  /** Pools the configured subsidy manager was checked against, so the read happens once per pool. */
  private readonly checkedPools = new Set<string>();

  constructor(
    private readonly config: SipaBroadcasterConfig,
    private readonly deps: SipaBroadcasterDeps,
  ) {}

  private async init(): Promise<void> {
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

    // Register the SIPABroadcaster contract in resolver's wallet.
    const broadcasterInstance = await node.getContract(this.config.sipaBroadcasterAddress);
    if (!broadcasterInstance) {
      throw new Error(`SIPABroadcaster not registered at ${this.config.sipaBroadcasterAddress}`);
    }
    await wallet.registerContract(broadcasterInstance, SIPABroadcasterContract.artifact);

    this.wallet = wallet;
    this.account = account;
    this.node = node;
  }

  private ensureInit(): Promise<void> {
    return (this.initPromise ??= this.init());
  }

  /** Fee-juice balance of the broadcast account, in base units. Initializes the wallet on first call. */
  async feeJuiceBalance(): Promise<bigint> {
    await this.ensureInit();
    return getFeeJuiceBalance(this.account!.address, this.node!);
  }

  /**
   * The recipient's note plus one sweep operation per funded token, in one L2 tx. Returns the L2 tx hash so the
   * watcher can later prune the record once the tx finalizes.
   */
  async broadcast(record: ResolutionRecord, tokens: EthAddress[]): Promise<TxHash> {
    await this.ensureInit();
    const [first, ...rest] = await this.buildOperations(record, tokens);
    const broadcaster = SIPABroadcasterContract.at(this.config.sipaBroadcasterAddress, this.wallet!);
    const intentHash = keccak256(encodeDepositIntentData(record.recipientCommitment));
    const note = {
      recipient: AztecAddress.fromStringUnsafe(record.recipientL2Address),
      sharedSecretSalt: Fr.fromString(record.sharedSecretSalt),
      // CCIP resolutions always produce resweepable SIPAs.
      resweepable: true,
      intentHash,
    };
    const txHash = await this.send([
      broadcastSipa(broadcaster, note, first),
      ...rest.map(operation => broadcastL1Operation(broadcaster, operation)),
    ]);
    this.log.info(`broadcast sipa ${record.sipa} (${tokens.length} token${tokens.length === 1 ? '' : 's'})`);
    return txHash;
  }

  private async send(interactions: ContractFunctionInteraction[]): Promise<TxHash> {
    const from = this.account!.address;
    const interaction = interactions.length === 1 ? interactions[0] : new BatchCall(this.wallet!, interactions);
    const { receipt } = await interaction.send({ from });
    return receipt.txHash;
  }

  /**
   * One sweep operation per funded token. A deposit's intent is the recipient commitment alone, with no proofs;
   * the SIPA address commits to its keccak. An undeployed SIPA is deployed and swept through Multicall3, a
   * deployed one swept in place, because a second `deploySIPA` reverts on the create2 collision.
   */
  private async buildOperations(record: ResolutionRecord, tokens: EthAddress[]): Promise<BroadcastL1Operation[]> {
    if (tokens.length === 0) {
      throw new Error(`sipa ${record.sipa} has no funded token to broadcast`);
    }
    const intentData = encodeDepositIntentData(record.recipientCommitment);
    const [implementation, deployed, chainId, depositSubsidyManager] = await Promise.all([
      this.deps.depositSIPAImplementationFor(record.depositPool),
      isContractDeployed(this.deps.publicClient, record.sipa.toString() as Address),
      this.chainId(),
      this.subsidyManagerFor(record.depositPool),
    ]);
    return tokens.map(token =>
      buildSipaSweepOperation({
        deployed,
        sipa: record.sipa.toString() as Address,
        sipaFactory: this.deps.sipaFactory.toString() as Address,
        deployArgs: {
          implementation: implementation.toString() as Address,
          intentHash: keccak256(intentData),
          recoveryCommitment: record.recoveryCommitment,
          rollupVersion: record.rollupVersion,
          resweepable: true,
        },
        sweepArgs: {
          token: token.toString() as Address,
          relayer: this.config.operationExecutor.toString() as Address,
          intentData,
          proofs: '0x',
        },
        depositSubsidyManager: depositSubsidyManager?.toString() as Address | undefined,
        payoutToken: depositPayoutTokenFor(chainId, token).toString() as Address,
        // The resolver broadcasts a SIPA only after it sees the deposit land, so the sweep is ready the moment
        // the relayer discovers the operation.
        condition: L1OperationCondition.immediate(),
      }),
    );
  }

  private chainId(): Promise<bigint> {
    return (this.chainIdPromise ??= this.deps.publicClient.getChainId().then(BigInt));
  }

  /**
   * The configured subsidy manager, once it is known to serve `depositPool`. `sweepForSubsidy` refuses a SIPA of
   * another pool, so a mismatch would broadcast a sweep no relayer can execute; refusing here keeps the record
   * funded and visible until the resolver is cut over to the pool's own manager.
   */
  private async subsidyManagerFor(depositPool: EthAddress): Promise<EthAddress | undefined> {
    const manager = this.config.depositSubsidyManager;
    if (!manager) {
      return undefined;
    }
    const pool = depositPool.toString().toLowerCase();
    if (!this.checkedPools.has(pool)) {
      const served = await this.deps.publicClient.readContract({
        address: manager.toString() as Address,
        abi: DepositSubsidyManagerAbi,
        functionName: 'POOL',
      });
      if (served.toLowerCase() !== pool) {
        throw new Error(`deposit subsidy manager ${manager} serves pool ${served}, not ${depositPool}`);
      }
      this.checkedPools.add(pool);
    }
    return manager;
  }
}
