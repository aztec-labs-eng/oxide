import { MULTI_CALL_3_ADDRESS } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';

/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['deposits', 'withdrawals'] as const;
export type RelayerMode = (typeof RELAYER_MODES)[number];

/** Signer backends implemented in this scaffold. Remote signer backends can extend this union later. */
export const SIGNER_BACKENDS = ['env', 'keystore'] as const;
export type SignerBackend = (typeof SIGNER_BACKENDS)[number];

/** Resolver filtering mode for SIPA registry entries. */
export const RESOLVER_SCOPES = ['all', 'allowlist'] as const;
export type ResolverScope = (typeof RESOLVER_SCOPES)[number];

/** Canonical Multicall3 deployment; batches the deploy+sweep into one atomic L1 tx. */
export const DEFAULT_MULTICALL3_ADDRESS = MULTI_CALL_3_ADDRESS;

/**
 * Operator-local policy for submitting deposit sweeps.
 *
 * Sweep reward is the sender-funded deposit fee plus any deposit subsidy, paid in the portal token.
 * Profit is evaluated in the price oracle's common quote currency.
 * `depositSubsidyManager` is required when deposit submission is enabled; `withdrawalSubsidyManager` when withdrawal submission is enabled.
 */
export interface DepositSubmissionConfig {
  /** Deposit SubsidyManager passed to `SIPA.sweep`. */
  depositSubsidyManager?: EthAddress;
  /** Address credited the sweep reward; defaults to the signer address. */
  rewardReceiver?: EthAddress;
  /** Minimum acceptable profit in the price oracle's common quote currency. */
  minProfit: bigint;
  /** Multiplier applied to the simulated gas estimate before submission. */
  gasSafetyMultiplier: number;
  /** Optional ceiling on `maxFeePerGas` (wei); sweeps above it are deferred. */
  maxFeePerGas?: bigint;
  /** Submit sweeps and withdrawal batches even when unprofitable. */
  allowUnprofitable: boolean;
  /** Multicall3 address used for the atomic deploy+sweep. */
  multicall3Address: EthAddress;
  /** Backoff before re-checking a deferred target. */
  retryBackoffMs: number;
  /** Max submission attempts before a target is parked. */
  maxAttempts: number;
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
  depositSubmission: DepositSubmissionConfig;
  withdrawalSubsidyManager?: EthAddress;
  /** Fresh-DB withdrawal discovery start checkpoint; ignored once the store has a cursor. */
  withdrawalStartCheckpoint?: number;
  /** Times a withdrawal job may be re-queued after a failed build or submission before it is dropped. */
  withdrawalMaxRetries?: number;
  proverRewardRecipient?: EthAddress;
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
  proverRewardRecipient?: string;
  rewardReceiver?: string;
  minProfit?: string;
  gasSafetyMultiplier?: number;
  maxFeePerGas?: string;
  allowUnprofitable?: boolean;
  multicall3?: string;
  sweepRetryBackoffMs?: number;
  sweepMaxAttempts?: number;
  predicateApiKey?: string;
  predicateVerificationHash?: string;
  predicateChain?: string;
  predicateBaseUrl?: string;
  predicateTimeoutMs?: number;
}
