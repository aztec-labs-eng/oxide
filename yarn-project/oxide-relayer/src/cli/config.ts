import type { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '../l1_operations/predicate_screener.js';
import type { ProverCommanderOptions, ProverRunConfig } from '../prover/cli.js';

/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['l1-operations', 'fpc-funding', 'epoch-proofs'] as const;
export type RelayerMode = (typeof RELAYER_MODES)[number];

/** Signer backends implemented in this scaffold. Remote signer backends can extend this union later. */
export const SIGNER_BACKENDS = ['env', 'keystore'] as const;
export type SignerBackend = (typeof SIGNER_BACKENDS)[number];

/**
 * Operator-local policy for executing broadcast L1 operations. Only present when the l1-operations mode is
 * enabled.
 *
 * Operations submit through the deployment env manifest's published OperationExecutor for the version. Wherever
 * the chain has a Flashbots Protect endpoint (see `l1/flashbots_protect.ts`) submission goes through it, so lost
 * races and unprofitable executions revert for free.
 */
export interface L1OperationsSubmissionConfig {
  /** Backoff before re-checking a deferred operation. After a reverting simulation it doubles on each revert. */
  retryBackoffMs: number;
  /** Time from when an operation is recorded until a deferral drops it, whatever the defer cause. */
  maxPendingAgeMs: number;
  /**
   * Percentage by which the tx fee ceiling allows the latest base fee to increase. minPayout is priced at the ceiling,
   * so more headroom keeps a tx valid through a larger base-fee increase but defers more operations as unprofitable.
   */
  maxFeeHeadroomPercent?: number;
}

/**
 * Fully normalized runtime config for the relayer.
 *
 * Commander owns CLI/env collection; this type is the boundary the rest of the relayer should depend on.
 */
export interface RunConfig extends ProverRunConfig {
  deploymentEnvManifestUrl: string;
  /** The deployment this relayer serves: the portal of one entry of the v4 manifest. */
  portal: EthAddress;
  /**
   * L1 RPC for every read, and for submission too on a chain with no Flashbots Protect endpoint. Rejected when
   * it points at Protect: submission picks its own endpoint and takes no configuration (`l1/flashbots_protect.ts`).
   */
  readL1RpcUrl: string;
  /** Block window of an L1 tx on every chain: the Protect drop window, and the window the relayer expires a tx on. */
  flashbotsBlockRange: number;
  /** Cap on the `maxFeePerGas` of every relayer tx. Unset means no relayer cap. */
  l1MaxFeePerGasGwei?: number;
  aztecNodeUrl: string;
  aztecNodeApiKey?: string;
  modes: RelayerMode[];
  signer: SignerConfig;
  state: StateConfig;
  sdnUrl?: string;
  /** Blocks per L1 `eth_getLogs` call of the balance watcher's transfer scan. */
  logScanWindow?: bigint;
  /**
   * Run every check up to the L1 send, then skip the send: nothing is signed or broadcast. The flows continue as if
   * the tx was mined, so metrics show what a real relayer would do. With no signer key configured, the signer is an
   * ephemeral key.
   */
  disableSubmission: boolean;
  /** Submit even when unprofitable. */
  allowUnprofitable: boolean;
  /**
   * L1 tokens that fund SIPAs, in addition to the portal's underlying token, which the relayer always watches. On a
   * deployment with a Curve 3pool, the SIPAs also take USDC and USDT and swap them into the underlying token.
   */
  depositTokens?: EthAddress[];
  /** The ETH/USD feed to price with. Unset, the relayer prices with the feed of the deployment's withdrawal subsidy. */
  priceFeed?: EthAddress;
  /** Interval between L1 operation poll cycles (broadcast sync, quote, submission). */
  l1OperationsPollIntervalMs?: number;
  /** Accepted payout tokens for L1 operations. Defaults to the manifest entry's `token` if unset. */
  l1OperationsPayoutTokens?: EthAddress[];
  /** Present only when the l1-operations mode is enabled. */
  l1OperationsSubmission?: L1OperationsSubmissionConfig;
  /** Interval between FPC funder bounty checks. */
  fpcFundingPollIntervalMs?: number;
  predicate?: PredicateScreenerConfig;
}

/** Local L1 signing configuration. Optional when `disableSubmission` is true: a random key is then used. */
export interface SignerConfig {
  backend: SignerBackend;
  privateKeyEnvVar: string;
  keystorePath?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
}

/** Persistent SQLite state for each deployment. */
export interface StateConfig {
  backend: 'sqlite';
  sqlitePath: string;
}

const REDACTED = '<redacted>';

/**
 * The config as a loggable object. Secrets are redacted. Only the origin of each URL is kept, because RPC
 * providers and signed URLs put credentials in the path or the query.
 */
export function redactRunConfig(config: RunConfig): Record<string, unknown> {
  const redacted = {
    ...config,
    portal: config.portal.toString(),
    l1OperationsPayoutTokens: config.l1OperationsPayoutTokens?.map(token => token.toString()),
    deploymentEnvManifestUrl: urlOrigin(config.deploymentEnvManifestUrl),
    sdnUrl: config.sdnUrl && urlOrigin(config.sdnUrl),
    depositTokens: config.depositTokens?.map(token => token.toString()),
    priceFeed: config.priceFeed?.toString(),
    readL1RpcUrl: urlOrigin(config.readL1RpcUrl),
    aztecNodeUrl: urlOrigin(config.aztecNodeUrl),
    aztecNodeApiKey: config.aztecNodeApiKey && REDACTED,
    proverNodeUrl: config.proverNodeUrl && urlOrigin(config.proverNodeUrl),
    signer: { ...config.signer, keystorePassword: config.signer.keystorePassword && REDACTED },
    predicate: config.predicate && { ...config.predicate, apiKey: REDACTED, log: undefined },
  };
  return JSON.parse(JSON.stringify(redacted, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));
}

export function urlOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return REDACTED;
  }
}

/** Raw Commander option object before relayer cross-field validation is applied. */
export interface CommanderRunOptions extends ProverCommanderOptions {
  deploymentEnvManifest?: string;
  portal?: string;
  readL1Rpc?: string;
  flashbotsBlockRange?: number;
  l1MaxFeePerGasGwei?: number;
  aztecNode?: string;
  modes?: string;
  signer?: SignerBackend;
  privateKeyEnv?: string;
  keystore?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
  stateBackend?: string;
  state?: string;
  sdnUrl?: string;
  logScanWindow?: number;
  disableSubmission?: boolean;
  l1OperationsPollIntervalMs?: number;
  fpcFundingPollIntervalMs?: number;
  l1OperationsRetryBackoffMs?: number;
  l1OperationsMaxPendingAgeSeconds?: number;
  l1OperationsMaxFeeHeadroomPercent?: number;
  l1OperationsPayoutTokens?: string;
  allowUnprofitable?: boolean;
  depositTokens?: EthAddress[];
  priceFeed?: EthAddress;
  predicateApiKey?: string;
  predicateVerificationHash?: string;
  predicateChain?: string;
}
