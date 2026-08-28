import { enumConfigHelper } from '@aztec/foundation/config';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';

import { Command } from 'commander';

import {
  type CommanderRunOptions,
  type DepositSubmissionConfig,
  type L1OperationsSubmissionConfig,
  RELAYER_MODES,
  type RelayerMode,
  type RunConfig,
  type SignerBackend,
} from './config.js';
import { exportLegacyWithdrawals } from './legacy_withdrawal_recovery.js';
import { RUN_OPTIONS, addOptions } from './options.js';

/**
 * Build the public `oxide-relayer` CLI.
 *
 * Runtime callers should use Commander directly (`program.parseAsync()`), which defaults to `process.argv`.
 * The injected runner keeps process startup thin and lets tests capture the normalized config without
 * starting the long-running relayer loop.
 */
export function createCliProgram(run: (config: RunConfig) => Promise<void> | void): Command {
  const program = new Command();
  program
    .name('oxide-relayer')
    .description('Oxide relayer')
    .showHelpAfterError()
    .action(() => {
      program.help();
    })
    .addCommand(
      createRunCommand().action(async (options: CommanderRunOptions) => {
        const config = runOptionsToConfig(options);
        await run(config);
      }),
    )
    .addCommand(createRecoveryCommand());
  return program;
}

function createRecoveryCommand(): Command {
  const recovery = new Command('recovery').description('inspect state from an earlier relayer version');
  recovery.addCommand(
    new Command('export-legacy-withdrawals')
      .description('export quarantined legacy withdrawal jobs without changing the database')
      .requiredOption('--sqlite-path <path>', 'path to the relayer SQLite database')
      .option('--format <format>', 'output format: json or tsv', 'json')
      .action(async (options: { sqlitePath: string; format: string }) => {
        await exportLegacyWithdrawals(options.sqlitePath, options.format);
      }),
  );
  return recovery;
}

/** Build the `run` subcommand from the declarative option table. */
function createRunCommand(): Command {
  const command = new Command('run')
    .description('watch Oxide state and submit profitable L1 relayer transactions')
    .allowExcessArguments(false);

  addOptions(command, RUN_OPTIONS);
  return command;
}

/**
 * Convert Commander's raw option bag into the stable relayer config.
 *
 * This is where cross-field rules live: state backend support, resolver allowlist requirements,
 * signer defaulting, and submission disable flag.
 */
function runOptionsToConfig(opts: CommanderRunOptions): RunConfig {
  const disableSubmission = opts.disableSubmission ?? false;
  const privateKeyEnvVar = opts.privateKeyEnv!;
  const stateBackend = opts.stateBackend!;
  if (stateBackend !== 'sqlite') {
    throw new Error(`unsupported --state-backend '${stateBackend}'. Only sqlite is implemented in this package.`);
  }

  const resolverScope = opts.resolverScope!;
  const resolverAllowlist = parseCsv(opts.resolverAllowlist).map(addr => EthAddress.fromString(addr));
  if (resolverScope === 'allowlist' && resolverAllowlist.length === 0) {
    throw new Error('--resolver-allowlist is required when --resolver-scope allowlist is selected.');
  }

  const modes = parseModes(opts.modes!);
  if (modes.includes('epoch-proofs') && !opts.proverNodeUrl) {
    throw new Error(
      '--prover-node-url or OXIDE_RELAYER_PROVER_NODE_URL is required when the epoch-proofs mode is enabled.',
    );
  }

  const proverSubsidyManager =
    opts.proverSubsidyManager !== undefined ? EthAddress.fromString(opts.proverSubsidyManager) : undefined;

  const depositSubmission =
    modes.includes('deposits') && !disableSubmission ? toDepositSubmissionConfig(opts) : undefined;

  const l1OperationsSubmission =
    modes.includes('l1-operations') && !disableSubmission ? toL1OperationsSubmissionConfig(opts) : undefined;

  return {
    deploymentEnvManifestUrl:
      opts.deploymentEnvManifest ?? missing('--deployment-env-manifest or OXIDE_DEPLOYMENT_ENV_MANIFEST_URL'),
    version: opts.version ?? missing('--version or OXIDE_VERSION'),
    readL1RpcUrl: opts.readL1Rpc ?? missing('--read-l1-rpc, READ_L1_RPC_URL, L1_RPC_URL, or ETHEREUM_HOST'),
    flashbotsBlockRange: opts.flashbotsBlockRange!,
    aztecNodeUrl: opts.aztecNode ?? missing('--aztec-node, AZTEC_NODE_URL, or OXIDE_AZTEC_NODE_URL'),
    proverNodeUrl: opts.proverNodeUrl,
    earlyProofPolicy: toEarlyProofPolicy(opts),
    modes,
    signer: {
      backend: opts.signer ?? defaultSignerBackend(privateKeyEnvVar),
      privateKeyEnvVar,
      keystorePath: opts.keystore,
      keystorePassword: opts.keystorePassword,
      keystorePasswordFile: opts.keystorePasswordFile,
    },
    state: {
      backend: 'sqlite',
      sqlitePath: opts.sqlitePath ?? opts.state!,
    },
    resolverScope,
    resolverAllowlist,
    workerId: opts.workerId ?? `${process.pid}@${process.env.HOSTNAME ?? 'localhost'}`,
    leaseTtlMs: opts.leaseTtlMs!,
    depositPollIntervalMs: opts.depositPollIntervalMs!,
    disableSubmission,
    allowUnprofitable: opts.allowUnprofitable!,
    depositSubmission,
    l1OperationsPollIntervalMs: opts.l1OperationsPollIntervalMs!,
    l1OperationsSubmission,
    fpcFundingPollIntervalMs: opts.fpcFundingPollIntervalMs!,
    proverSubsidyManager,
    withdrawalStartCheckpoint: opts.withdrawalStartCheckpoint,
    withdrawalMaxRetries: opts.withdrawalMaxRetries,
    withdrawalDeferralBackoffMs: opts.withdrawalDeferralBackoffMs,
    withdrawalMinTip: toOptionalBigInt(opts.withdrawalMinTip),
    withdrawalMinProfit: toOptionalBigInt(opts.withdrawalMinProfit),
    withdrawalMinProfitMarginBps: toOptionalBigInt(opts.withdrawalMinProfitMarginBps),
    sanctionsScreening: toSanctionsScreeningConfig(opts),
  };
}

/**
 * Build the Predicate sanctions-screening config, or `undefined` when the feature is off. Screening is opt-in:
 * it stays off unless a Predicate option is set, and once any is set the api key, verification hash, and chain
 * are all required.
 */
function toSanctionsScreeningConfig(opts: CommanderRunOptions): PredicateScreenerConfig | undefined {
  const { predicateApiKey, predicateVerificationHash, predicateChain, predicateBaseUrl, predicateTimeoutMs } = opts;
  const configured =
    predicateApiKey !== undefined ||
    predicateVerificationHash !== undefined ||
    predicateChain !== undefined ||
    predicateBaseUrl !== undefined ||
    predicateTimeoutMs !== undefined;
  if (!configured) {
    return undefined;
  }
  if (!predicateApiKey || !predicateVerificationHash || !predicateChain) {
    throw new Error(
      'sanctions screening requires --predicate-api-key, --predicate-verification-hash, and --predicate-chain ' +
        '(or their OXIDE_RELAYER_PREDICATE_* env vars).',
    );
  }
  return {
    apiKey: predicateApiKey,
    verificationHash: predicateVerificationHash,
    chain: predicateChain,
    baseUrl: predicateBaseUrl,
    timeoutMs: predicateTimeoutMs,
  };
}

/**
 * Assemble the deposit-sweep submission policy from Commander's already-parsed option values. The
 * `!`-asserted fields all carry a default in the option table, so Commander always populates them;
 * `depositSubsidyManager`/`rewardReceiver` are unset when the corresponding CLI flags are omitted.
 */
function toDepositSubmissionConfig(opts: CommanderRunOptions): DepositSubmissionConfig {
  return {
    depositSubsidyManager: opts.depositSubsidyManager ? EthAddress.fromString(opts.depositSubsidyManager) : undefined,
    rewardReceiver: opts.rewardReceiver ? EthAddress.fromString(opts.rewardReceiver) : undefined,
    minProfit: BigInt(opts.minProfit!),
    retryBackoffMs: opts.sweepRetryBackoffMs!,
    batchSize: opts.depositBatchSize!,
  };
}

function toEarlyProofPolicy(opts: CommanderRunOptions): RunConfig['earlyProofPolicy'] {
  const { earlyProofMinProfit, earlyProofMinProfitMarginBps, earlyProofProvingCostPerCheckpoint } = opts;
  return {
    minEpochProfit: earlyProofMinProfit === undefined ? undefined : BigInt(earlyProofMinProfit),
    minEpochProfitMarginBps:
      earlyProofMinProfitMarginBps === undefined ? undefined : BigInt(earlyProofMinProfitMarginBps),
    provingCostPerCheckpoint:
      earlyProofProvingCostPerCheckpoint === undefined ? undefined : BigInt(earlyProofProvingCostPerCheckpoint),
  };
}

function toL1OperationsSubmissionConfig(opts: CommanderRunOptions): L1OperationsSubmissionConfig {
  return {
    retryBackoffMs: opts.l1OperationsRetryBackoffMs!,
    maxRetries: opts.l1OperationsMaxRetries!,
  };
}

function defaultSignerBackend(privateKeyEnvVar: string): SignerBackend {
  return process.env[privateKeyEnvVar] ? 'env' : 'keystore';
}

/** Parse and deduplicate the comma-separated mode list from CLI/env input. */
function parseModes(value: string): RelayerMode[] {
  const modes = parseCsv(value).map(mode => parseEnumValue(mode, RELAYER_MODES, 'relayer mode'));
  if (modes.length === 0) {
    throw new Error('--modes must include at least one mode.');
  }
  return [...new Set(modes)];
}

/** Parse comma-separated CLI/env list values. Empty segments are ignored so trailing commas are harmless. */
function parseCsv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
}

function parseEnumValue<const T extends readonly string[]>(value: string, allowed: T, label: string): T[number] {
  try {
    return enumConfigHelper([...allowed]).parseEnv!(value) as T[number];
  } catch {
    throw new Error(`invalid ${label} '${value}'. Expected one of: ${allowed.join(', ')}.`);
  }
}

function toOptionalBigInt(value: string | number | undefined): bigint | undefined {
  return value === undefined ? undefined : BigInt(value);
}

function missing(label: string): never {
  throw new Error(`missing required config: ${label}`);
}
