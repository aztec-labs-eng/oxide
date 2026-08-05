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
 * Sweep reward is the sender-funded deposit fee plus any deposit subsidy, paid in the portal token; the
 * executor wrapper asserts on-chain that the sweep pays out. `depositSubsidyManager` defaults from the env
 * registry and is only required from the CLI/env when the registry hasn't provisioned one; likewise for
 * `withdrawalSubsidyManager` when withdrawal submission is enabled.
 */
export interface DepositSubmissionConfig {
  /** DepositSubsidyManager passed to `SIPA.sweep`. */
  depositSubsidyManager?: EthAddress;
  /** Backoff before re-checking a deferred target. */
  retryBackoffMs: number;
}

/**
 * Operator-local policy for executing broadcast L1 operations. Only present when the l1-operations mode is
 * enabled and submission is not disabled.
 *
 * The executor pays the tx sender, so the operator must trust the deployment it points at. Submitting through
 * a private mempool (`--submission-rpc-url`, e.g. Flashbots Protect) makes lost races and unpaid executions
 * revert for free.
 */
export interface L1OperationsSubmissionConfig {
  /** Resolved OperationExecutor the operations execute through. */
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
  /** Private submission RPC (e.g. Flashbots Protect): raw sends go here, every other call uses `l1RpcUrl`. */
  submissionRpcUrl?: string;
  /** How long a privately-submitted tx may stay pending before it is treated as dropped. */
  submissionTxTimeoutMs?: number;
  /** Optional ProverNode RPC endpoint. When set, the relayer requests early withdrawal proofs. */
  proverNodeUrl?: string;
  /** Early-proof policy: the static accrued-tips threshold that triggers publishing a partial proof. */
  earlyProofPolicy?: Partial<EarlySubmitPolicy>;
  modes: RelayerMode[];
  signer: SignerConfig;
  state: StateConfig;
  resolverScope: ResolverScope;
  resolverAllowlist: EthAddress[];
  /** Interval between deposit relayer poll cycles (SIPA sync, deposit discovery, sweep submission). */
  depositPollIntervalMs: number;
  disableSubmission: boolean;
  /** Buffer multiplier applied to the estimated gas limit before submission. */
  gasSafetyMultiplier: number;
  /** Optional ceiling on `maxFeePerGas` (wei); submissions above it are deferred (deposits and l1-operations). */
  maxFeePerGas?: bigint;
  /** Submit without the on-chain payment guarantee (unwrapped sweeps/batches, zero L1-op payout floor). */
  allowUnprofitable: boolean;
  /** Present only when the deposits mode is enabled and submission is not disabled. */
  depositSubmission?: DepositSubmissionConfig;
  /** OperationExecutor override for all rails; defaults to the env registry's published executor. */
  operationExecutor?: EthAddress;
  /** Interval between L1 operation poll cycles (broadcast sync, estimation, submission). */
  l1OperationsPollIntervalMs?: number;
  /** Present only when the l1-operations mode is enabled and submission is not disabled. */
  l1OperationsSubmission?: L1OperationsSubmissionConfig;
  withdrawalSubsidyManager?: EthAddress;
  /** Fresh-DB withdrawal discovery start checkpoint; ignored once the store has a cursor. */
  withdrawalStartCheckpoint?: number;
  /** Times a withdrawal job may be re-queued after a failed build or submission before it is dropped. */
  withdrawalMaxRetries?: number;
  /** How long a declined withdrawal batch is held out of re-screening. */
  withdrawalDeferralBackoffMs?: number;
  /** Minimum per-withdrawal tip in portal token base units; withdrawals tipping less are parked until restart. */
  withdrawalMinTip?: bigint;
  /** Minimum batch reward in portal token base units, pinned as the Pool batch floor. */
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
  submissionRpcUrl?: string;
  submissionTxTimeoutMs?: number;
  proverNodeUrl?: string;
  earlyProofMinReward?: string;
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
  depositPollIntervalMs?: number;
  disableSubmission?: boolean;
  depositSubsidyManager?: string;
  withdrawalSubsidyManager?: string;
  withdrawalStartCheckpoint?: number;
  withdrawalMaxRetries?: number;
  withdrawalDeferralBackoffMs?: number;
  withdrawalMinTip?: string;
  operationExecutor?: string;
  l1OperationsPollIntervalMs?: number;
  l1OperationsRetryBackoffMs?: number;
  l1OperationsMaxRetries?: number;
  gasSafetyMultiplier?: number;
  maxFeePerGas?: string;
  allowUnprofitable?: boolean;
  sweepRetryBackoffMs?: number;
  predicateApiKey?: string;
  predicateVerificationHash?: string;
  predicateChain?: string;
  predicateBaseUrl?: string;
  predicateTimeoutMs?: number;
}
