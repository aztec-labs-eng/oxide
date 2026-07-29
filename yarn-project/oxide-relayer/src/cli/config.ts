import { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import type { EarlySubmitPolicy } from '@oxide/atlatl-oxide/types.js';

/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['deposits', 'withdrawals', 'l1-operations'] as const;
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
 * `depositSubsidyManager` defaults from the env registry and is only required from the CLI/env when the
 * registry hasn't provisioned one; likewise for `withdrawalSubsidyManager` when withdrawal submission is enabled.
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
}

/**
 * Operator-local policy for executing broadcast L1 operations. Only present when the l1-operations mode is
 * enabled and submission is not disabled.
 *
 * The executor pays the tx sender, so the operator must trust the deployment it points at. Routing
 * submission through a private mempool (set the relayer's L1 RPC to e.g. Flashbots Protect) makes lost
 * races and unprofitable executions revert for free.
 */
export interface L1OperationsSubmissionConfig {
  /** OperationExecutor override; defaults to the env registry's published executor for the version. */
  executor?: EthAddress;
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
  envRegistryUrl: string;
  version: string;
  l1RpcUrl: string;
  aztecNodeUrl: string;
  /** Optional ProverNode RPC endpoint. When set, the relayer requests early withdrawal proofs. */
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
  disableSubmission: boolean;
  /** Multiplier applied to the simulated gas estimate before submission (deposits and withdrawals). */
  gasSafetyMultiplier: number;
  /** Optional ceiling on `maxFeePerGas` (wei); submissions above it are deferred (deposits and l1-operations). */
  maxFeePerGas?: bigint;
  /** How long an L1 submission may stay unmined before timeout handling (ms). */
  l1TxTimeoutMs: number;
  /** Speed-up (re-price) attempts on a stalled L1 submission before timeout handling. */
  l1MaxSpeedUpAttempts: number;
  /** Floor on the priority fee (gwei) for L1 submissions. */
  l1MinPriorityFeePerGasGwei: number;
  /** Cancel (same-nonce self-transfer) an L1 submission that hits the timeout. */
  l1CancelTxOnTimeout: boolean;
  /** Override for the env registry's enclave URL (e.g. a private enclave for staging or load tests). */
  enclaveUrl?: string;
  /** Submit sweeps and withdrawal batches even when unprofitable. */
  allowUnprofitable: boolean;
  /** Present only when the deposits mode is enabled and submission is not disabled. */
  depositSubmission?: DepositSubmissionConfig;
  /** Interval between L1 operation poll cycles (broadcast sync, quote, submission). */
  l1OperationsPollIntervalMs?: number;
  /** Present only when the l1-operations mode is enabled and submission is not disabled. */
  l1OperationsSubmission?: L1OperationsSubmissionConfig;
  withdrawalSubsidyManager?: EthAddress;
  /** Fresh-DB withdrawal discovery start checkpoint; ignored once the store has a cursor. */
  withdrawalStartCheckpoint?: number;
  /** Times a withdrawal job may be re-queued after a failed build or submission before it is dropped. */
  withdrawalMaxRetries?: number;
  /** How long an unprofitable withdrawal batch is held out of re-pricing. */
  withdrawalDeferralBackoffMs?: number;
  /** Minimum per-withdrawal tip in portal token base units; withdrawals tipping less are parked until restart. */
  withdrawalMinTip?: bigint;
  /** Minimum batch reward in portal token base units, pinned as the Pool batch floor. */
  withdrawalMinBatchReward?: bigint;
  /** Minimum withdrawal batch profit in the price oracle's common quote currency. */
  withdrawalMinBatchProfit?: bigint;
  /** Minimum withdrawal batch profit margin in basis points of the reward value. */
  withdrawalMinBatchProfitMarginBps?: bigint;
  sanctionsScreening?: PredicateScreenerConfig;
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
  envRegistry?: string;
  version?: string;
  l1Rpc?: string;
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
  disableSubmission?: boolean;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  withdrawalStartCheckpoint?: number;
  withdrawalMaxRetries?: number;
  withdrawalDeferralBackoffMs?: number;
  withdrawalMinTip?: string;
  withdrawalMinBatchReward?: string;
  withdrawalMinBatchProfit?: string;
  withdrawalMinBatchProfitMarginBps?: number;
  operationExecutor?: string;
  l1OperationsPollIntervalMs?: number;
  l1OperationsRetryBackoffMs?: number;
  l1OperationsMaxRetries?: number;
  rewardReceiver?: string;
  minProfit?: string;
  gasSafetyMultiplier?: number;
  maxFeePerGas?: string;
  l1TxTimeoutMs?: number;
  l1MaxSpeedUpAttempts?: number;
  l1MinPriorityFeeGwei?: number;
  l1CancelTxOnTimeout?: boolean;
  enclaveUrl?: string;
  allowUnprofitable?: boolean;
  sweepRetryBackoffMs?: number;
  predicateApiKey?: string;
  predicateVerificationHash?: string;
  predicateChain?: string;
  predicateBaseUrl?: string;
  predicateTimeoutMs?: number;
}
