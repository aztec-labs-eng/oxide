import { enumConfigHelper } from '@aztec/foundation/config';
import { EthAddress } from '@aztec/foundation/eth-address';

import { Command } from 'commander';

import {
  type CommanderRunOptions,
  type DepositSubmissionConfig,
  RELAYER_MODES,
  type RelayerMode,
  type RunConfig,
  type SignerBackend,
} from './config.js';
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
    );
  return program;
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
  const depositSubmission = toDepositSubmissionConfig(opts);

  // Deposits and withdrawals can target different SubsidyManagers; the withdrawal one falls back to the 'main'
  // --subsidy-manager when dedicated flag is not set.
  const withdrawalSubsidyManager =
    opts.withdrawalSubsidyManager === undefined
      ? depositSubmission.subsidyManager
      : EthAddress.fromString(opts.withdrawalSubsidyManager);

  if (!disableSubmission) {
    if (modes.includes('deposits') && depositSubmission.subsidyManager === undefined) {
      throw new Error(
        '--subsidy-manager is required when the deposits mode is enabled and submission is not disabled.',
      );
    }
    if (modes.includes('withdrawals') && withdrawalSubsidyManager === undefined) {
      throw new Error(
        '--withdrawal-subsidy-manager (or --subsidy-manager) is required when the withdrawals mode is enabled and ' +
          'submission is not disabled.',
      );
    }
  }

  return {
    envRegistryUrl: opts.envRegistry ?? missing('--env-registry or OXIDE_ENV_REGISTRY_URL'),
    version: opts.version ?? missing('--version or OXIDE_VERSION'),
    l1RpcUrl: opts.l1Rpc ?? missing('--l1-rpc, L1_RPC_URL, or ETHEREUM_HOST'),
    aztecNodeUrl: opts.aztecNode ?? missing('--aztec-node, AZTEC_NODE_URL, or OXIDE_AZTEC_NODE_URL'),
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
    disableSubmission,
    depositSubmission,
    withdrawalSubsidyManager,
  };
}

/**
 * Assemble the deposit-sweep submission policy from Commander's already-parsed option values. The
 * `!`-asserted fields all carry a default in the option table, so Commander always populates them;
 * only `subsidyManager`/`rewardReceiver`/`maxFeePerGas` are genuinely optional.
 */
function toDepositSubmissionConfig(opts: CommanderRunOptions): DepositSubmissionConfig {
  return {
    subsidyManager: opts.subsidyManager === undefined ? undefined : EthAddress.fromString(opts.subsidyManager),
    rewardReceiver: opts.rewardReceiver === undefined ? undefined : EthAddress.fromString(opts.rewardReceiver),
    minProfit: BigInt(opts.minProfit!),
    gasSafetyMultiplier: opts.gasSafetyMultiplier!,
    maxFeePerGas: opts.maxFeePerGas === undefined ? undefined : BigInt(opts.maxFeePerGas),
    allowUnprofitable: opts.allowUnprofitable!,
    multicall3Address: EthAddress.fromString(opts.multicall3!),
    retryBackoffMs: opts.sweepRetryBackoffMs!,
    maxAttempts: opts.sweepMaxAttempts!,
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

function missing(label: string): never {
  throw new Error(`missing required config: ${label}`);
}
