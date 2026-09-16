import type { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import type { EarlySubmitPolicy } from '@oxide/atlatl-oxide/types.js';

/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['withdrawals', 'l1-operations', 'fpc-funding', 'epoch-proofs'] as const;
export type RelayerMode = (typeof RELAYER_MODES)[number];

/** Signer backends implemented in this scaffold. Remote signer backends can extend this union later. */
export const SIGNER_BACKENDS = ['env', 'keystore'] as const;
export type SignerBackend = (typeof SIGNER_BACKENDS)[number];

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
  /** The deployment this relayer serves: the portal of one entry of the v4 manifest. */
  portal: EthAddress;
  /**
   * L1 RPC for every read, and for submission too on a chain with no Flashbots Protect endpoint. Rejected when
   * it points at Protect: submission picks its own endpoint and takes no configuration (`l1_submission_rpc.ts`).
   */
  readL1RpcUrl: string;
  /** Protect drop window in blocks of 12s; the local tx expiry derives from it on mainnet and Sepolia. */
  flashbotsBlockRange: number;
  l1MinPriorityFeeGwei?: number;
  aztecNodeUrl: string;
  aztecNodeApiKey?: string;
  proverNodeUrl?: string;
  /** Early-proof profitability policy (min profit, profit margin, per-checkpoint proving cost). Unset fields
   *  fall back to the atlatl-js defaults. */
  earlyProofPolicy?: Partial<EarlySubmitPolicy>;
  modes: RelayerMode[];
  signer: SignerConfig;
  state: StateConfig;
  workerId: string;
  leaseTtlMs: number;
  sdnUrl?: string;
  /** Blocks per L1 `eth_getLogs` call of the balance watcher's transfer scan. */
  logScanWindow?: bigint;
  disableSubmission: boolean;
  /** Submit withdrawal batches even when unprofitable. Never zeroes the L1-operation payout floor. */
  allowUnprofitable: boolean;
  /** Interval between L1 operation poll cycles (broadcast sync, quote, submission). */
  l1OperationsPollIntervalMs?: number;
  /** Present only when the l1-operations mode is enabled and submission is not disabled. */
  l1OperationsSubmission?: L1OperationsSubmissionConfig;
  /** Interval between FPC funder bounty checks. */
  fpcFundingPollIntervalMs?: number;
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
  portal?: string;
  readL1Rpc?: string;
  flashbotsBlockRange?: number;
  l1MinPriorityFeeGwei?: number;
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
  workerId?: string;
  leaseTtlMs?: number;
  sdnUrl?: string;
  logScanWindow?: number;
  disableSubmission?: boolean;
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
  allowUnprofitable?: boolean;
  predicateApiKey?: string;
  predicateVerificationHash?: string;
  predicateChain?: string;
  predicateBaseUrl?: string;
  predicateTimeoutMs?: number;
}
