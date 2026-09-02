import { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import type { EarlySubmitPolicy } from '@oxide/atlatl-oxide/types.js';

/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['deposits', 'withdrawals', 'l1-operations', 'fpc-funding', 'epoch-proofs'] as const;
export type RelayerMode = (typeof RELAYER_MODES)[number];

/** Signer backends implemented in this scaffold. Remote signer backends can extend this union later. */
export const SIGNER_BACKENDS = ['env', 'keystore'] as const;
export type SignerBackend = (typeof SIGNER_BACKENDS)[number];

/** Resolver filtering mode for SIPA registry entries. */
export const RESOLVER_SCOPES = ['all', 'allowlist'] as const;
export type ResolverScope = (typeof RESOLVER_SCOPES)[number];

/**
 * Operator-local policy for submitting deposit sweeps. Only meaningful (and only present on `RunConfig`) when
 * the deposits mode is enabled and submission is not disabled.
 *
 * Sweep reward is the sender-funded deposit fee plus any deposit subsidy, paid in the portal token.
 * Profit is evaluated in the price oracle's common quote currency.
 * `depositSubsidyManager` defaults from the env manifest and is only required from the CLI/env when the
 * manifest hasn't provisioned one; likewise for `withdrawalSubsidyManager` when withdrawal submission is enabled.
 */
export interface DepositSubmissionConfig {
  /** DepositSubsidyManager passed to `SIPA.sweep`. */
  depositSubsidyManager?: EthAddress;
  /** Address credited the sweep reward; defaults to the signer address. */
  rewardReceiver?: EthAddress;
  /** Minimum acceptable profit in the price oracle's common quote currency. */
  minProfit: bigint;
  /** Backoff before re-checking a deferred target. */
  retryBackoffMs: number;
  /** Maximum number of sweep transactions in one Protect submission batch. */
  batchSize: number;
}

/**
 * Operator-local policy for executing broadcast L1 operations. Only present when the l1-operations mode is
 * enabled and submission is not disabled.
 *
 * Operations submit through the deployment env manifest's published OperationExecutor for the version. Wherever
 * the chain has a Flashbots Protect endpoint (see `l1_submission_rpc.ts`) submission goes through it, so lost
 * races and unprofitable executions revert for free.
 */
export interface L1OperationsSubmissionConfig {
  /** Backoff before re-checking a deferred operation. */
  retryBackoffMs: number;
  /** Failed executor simulations before an operation is dropped. */
  maxRetries: number;
}

/**
 * Fully normalized runtime config for the relayer.
 *
 * Commander owns CLI/env collection; this type is the boundary the rest of the relayer should depend on.
 */
export interface RunConfig {
  deploymentEnvManifestUrl: string;
  version: string;
  /**
   * L1 RPC for every read, and for submission too on a chain with no Flashbots Protect endpoint. Rejected when
   * it points at Protect: submission picks its own endpoint and takes no configuration (`l1_submission_rpc.ts`).
   */
  readL1RpcUrl: string;
  /** Flashbots Protect drop window in blocks of 12s; ignored on a chain with no Protect endpoint. */
  flashbotsBlockRange: number;
  /** Minimum L1 priority fee per gas in gwei. The fee strategy can use a higher value. */
  minimumPriorityFeePerGas?: number;
  aztecNodeUrl: string;
  proverNodeUrl?: string;
  /** Early-proof profitability policy (min profit, profit margin, per-checkpoint proving cost). Unset fields
   *  fall back to the atlatl-js defaults. */
  earlyProofPolicy?: Partial<EarlySubmitPolicy>;
  modes: RelayerMode[];
  signer: SignerConfig;
  state: StateConfig;
  resolverScope: ResolverScope;
  resolverAllowlist: EthAddress[];
  workerId: string;
  leaseTtlMs: number;
  /** Interval between deposit relayer poll cycles (SIPA sync, deposit discovery, sweep submission). */
  depositPollIntervalMs: number;
  sdnUrl?: string;
  /** Blocks of funder history screened below a SIPA's discovery block before its sweep is submitted. */
  funderLookbackBlocks?: bigint;
  /** Blocks per L1 `eth_getLogs` call, for transfer discovery and funder screening alike. */
  logScanWindow?: bigint;
  disableSubmission: boolean;
  /** Submit sweeps and withdrawal batches even when unprofitable. Never zeroes the L1-operation payout floor. */
  allowUnprofitable: boolean;
  /** Present only when the deposits mode is enabled and submission is not disabled. */
  depositSubmission?: DepositSubmissionConfig;
  /** Interval between L1 operation poll cycles (broadcast sync, quote, submission). */
  l1OperationsPollIntervalMs?: number;
  /** Present only when the l1-operations mode is enabled and submission is not disabled. */
  l1OperationsSubmission?: L1OperationsSubmissionConfig;
  /** Interval between FPC funder bounty checks. */
  fpcFundingPollIntervalMs?: number;
  withdrawalSubsidyManager?: EthAddress;
  /** Fresh-DB withdrawal discovery start checkpoint; ignored once the store has a cursor. */
  withdrawalStartCheckpoint?: number;
  /** Times a withdrawal job may be re-queued after a failed build or submission before it is dropped. */
  withdrawalMaxRetries?: number;
  /** How long a Portal whose set of proven withdrawals did not change is left alone after a declined evaluation. */
  withdrawalDeferralBackoffMs?: number;
  /** Minimum per-withdrawal tip in portal token base units; withdrawals tipping less are parked until restart. */
  withdrawalMinTip?: bigint;
  /** Minimum withdrawal batch profit in the price oracle's common quote currency. */
  withdrawalMinBatchProfit?: bigint;
  /** Minimum withdrawal batch profit margin in basis points of the reward value. */
  withdrawalMinBatchProfitMarginBps?: bigint;
  predicate?: PredicateScreenerConfig;
}

/** Local L1 signing configuration. The signer is not loaded when `disableSubmission` is true. */
export interface SignerConfig {
  backend: SignerBackend;
  privateKeyEnvVar: string;
  keystorePath?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
}

/** State backend selection. SQLite is the public Docker/default backend for this ticket. */
export interface StateConfig {
  backend: 'sqlite';
  sqlitePath: string;
}

/** Raw Commander option object before relayer cross-field validation is applied. */
export interface CommanderRunOptions {
  deploymentEnvManifest?: string;
  version?: string;
  readL1Rpc?: string;
  flashbotsBlockRange?: number;
  minimumPriorityFeePerGas?: number;
  aztecNode?: string;
  proverNodeUrl?: string;
  earlyProofMinProfit?: string;
  earlyProofMinProfitMarginBps?: string;
  earlyProofProvingCostPerCheckpoint?: string;
  modes?: string;
  signer?: SignerBackend;
  privateKeyEnv?: string;
  keystore?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
  stateBackend?: string;
  state?: string;
  sqlitePath?: string;
  resolverScope?: ResolverScope;
  resolverAllowlist?: string;
  workerId?: string;
  leaseTtlMs?: number;
  depositPollIntervalMs?: number;
  sdnUrl?: string;
  funderLookbackBlocks?: number;
  logScanWindow?: number;
  disableSubmission?: boolean;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  withdrawalStartCheckpoint?: number;
  withdrawalMaxRetries?: number;
  withdrawalDeferralBackoffMs?: number;
  withdrawalMinTip?: string;
  withdrawalMinBatchProfit?: string;
  withdrawalMinBatchProfitMarginBps?: number;
  l1OperationsPollIntervalMs?: number;
  fpcFundingPollIntervalMs?: number;
  l1OperationsRetryBackoffMs?: number;
  l1OperationsMaxRetries?: number;
  rewardReceiver?: string;
  minProfit?: string;
  allowUnprofitable?: boolean;
  sweepRetryBackoffMs?: number;
  depositBatchSize?: number;
  predicateApiKey?: string;
  predicateVerificationHash?: string;
  predicateChain?: string;
  predicateBaseUrl?: string;
  predicateTimeoutMs?: number;
}
