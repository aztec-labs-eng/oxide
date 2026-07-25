import { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';

/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['deposits', 'withdrawals', 'l1-operations'] as const;
export type RelayerMode = (typeof RELAYER_MODES)[number];

export const SIGNER_BACKENDS = ['env', 'keystore'] as const;
export type SignerBackend = (typeof SIGNER_BACKENDS)[number];

/** Resolver filtering mode for SIPA registry entries. */
export const RESOLVER_SCOPES = ['all', 'allowlist'] as const;
export type ResolverScope = (typeof RESOLVER_SCOPES)[number];

/** Operator-local policy for submitting deposit sweeps. */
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
 * Operator-local policy for executing broadcast L1 operations. The executor pays the tx sender, so the operator must
 * trust the deployment it points at.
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
 * Fully normalized runtime config. Commander owns CLI/env collection; this type is the boundary the rest of the
 * relayer depends on.
 */
export interface RunConfig {
  envRegistryUrl: string;
  version: string;
  l1RpcUrl: string;
  aztecNodeUrl: string;
  /** Optional ProverNode RPC endpoint. When set, the relayer requests early withdrawal proofs. */
  proverNodeUrl?: string;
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
  sanctionsScreening?: PredicateScreenerConfig;
}

/** Local L1 signing configuration. */
export interface SignerConfig {
  backend: SignerBackend;
  privateKeyEnvVar: string;
  keystorePath?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
}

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
  operationExecutor?: string;
  l1OperationsPollIntervalMs?: number;
  l1OperationsRetryBackoffMs?: number;
  l1OperationsMaxRetries?: number;
  rewardReceiver?: string;
  minProfit?: string;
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
