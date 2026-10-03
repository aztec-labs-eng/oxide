import { enumConfigHelper } from '@aztec/foundation/config';
import { EthAddress } from '@aztec/foundation/eth-address';

import { Command } from 'commander';

import type { PredicateScreenerConfig } from '../l1_operations/predicate_screener.js';
import { toProverRunConfig } from '../prover/cli.js';
import { relayerVersion } from '../version.js';
import {
  type CommanderRunOptions,
  type L1OperationsSubmissionConfig,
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
    .version(relayerVersion())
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
 * This is where cross-field rules live: state backend support, signer defaulting, and submission disable flag.
 */
// Environment only: a command-line option would put the key in argv, readable by any process.
function aztecNodeApiKeyFromEnv(): string | undefined {
  return process.env.AZTEC_NODE_API_KEY?.trim() || process.env.OXIDE_AZTEC_NODE_API_KEY?.trim() || undefined;
}

function runOptionsToConfig(opts: CommanderRunOptions): RunConfig {
  const disableSubmission = opts.disableSubmission ?? false;
  const disableExecution = opts.disableExecution ?? false;
  const privateKeyEnvVar = opts.privateKeyEnv!;
  const stateBackend = opts.stateBackend!;
  if (stateBackend !== 'sqlite') {
    throw new Error(`unsupported --state-backend '${stateBackend}'. Only sqlite is implemented in this package.`);
  }

  const modes = parseModes(opts.modes!);
  if (disableExecution && disableSubmission) {
    throw new Error('--disable-execution cannot run with --disable-submission');
  }
  if (disableExecution && modes.some(mode => mode !== 'l1-operations')) {
    throw new Error('--disable-execution supports only l1-operations mode');
  }
  // only the first prover can claim tips.
  if (disableSubmission && modes.includes('epoch-proofs')) {
    throw new Error('epoch-proofs mode cannot run with --disable-submission');
  }
  const prover = toProverRunConfig(opts, modes);

  const l1OperationsSubmission = modes.includes('l1-operations') ? toL1OperationsSubmissionConfig(opts) : undefined;

  return {
    receipts: {
      bridge: opts.bridgeReceipt ?? missing('--bridge-receipt or OXIDE_BRIDGE_RECEIPT'),
      channel: opts.channelReceipt ?? missing('--channel-receipt or OXIDE_CHANNEL_RECEIPT'),
      fleet: opts.fleetReceipt ?? missing('--fleet-receipt or OXIDE_FLEET_RECEIPT'),
    },
    deploymentEnvManifestUrl: opts.deploymentEnvManifest,
    readL1RpcUrl: opts.readL1Rpc ?? missing('--read-l1-rpc, READ_L1_RPC_URL, L1_RPC_URL, or ETHEREUM_HOST'),
    flashbotsBlockRange: opts.flashbotsBlockRange!,
    l1MaxFeePerGasGwei: opts.l1MaxFeePerGasGwei,
    aztecNodeUrl: opts.aztecNode ?? missing('--aztec-node, AZTEC_NODE_URL, or OXIDE_AZTEC_NODE_URL'),
    aztecNodeApiKey: aztecNodeApiKeyFromEnv(),
    ...prover,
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
      sqlitePath: opts.state!,
    },
    sdnUrl: opts.sdnUrl,
    logScanWindow: BigInt(opts.logScanWindow!),
    disableSubmission,
    disableExecution,
    allowUnprofitable: opts.allowUnprofitable!,
    l1OperationsPollIntervalMs: opts.l1OperationsPollIntervalMs!,
    l1OperationsPayoutTokens:
      opts.l1OperationsPayoutTokens === undefined
        ? undefined
        : parseEthAddresses(opts.l1OperationsPayoutTokens, '--l1-operations-payout-tokens'),
    l1OperationsSubmission,
    fpcFundingPollIntervalMs: opts.fpcFundingPollIntervalMs!,
    predicate: toPredicateConfig(opts),
  };
}

/**
 * Build the Predicate sanctions-screening config, or `undefined` when the feature is off. Screening is opt-in:
 * it stays off unless a Predicate option is set, and once any is set the api key, verification hash, and chain
 * are all required.
 */
function toPredicateConfig(opts: CommanderRunOptions): PredicateScreenerConfig | undefined {
  const { predicateApiKey, predicateVerificationHash, predicateChain } = opts;
  const configured =
    predicateApiKey !== undefined || predicateVerificationHash !== undefined || predicateChain !== undefined;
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
  };
}

function toL1OperationsSubmissionConfig(opts: CommanderRunOptions): L1OperationsSubmissionConfig {
  return {
    retryBackoffMs: opts.l1OperationsRetryBackoffMs!,
    maxPendingAgeMs: opts.l1OperationsMaxPendingAgeSeconds! * 1000,
    maxFeeHeadroomPercent: opts.l1OperationsMaxFeeHeadroomPercent!,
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

/** Parse a comma-separated list of L1 addresses from CLI/env input. `label` names the option in errors. */
function parseEthAddresses(value: string, label: string): EthAddress[] {
  const addresses = parseCsv(value).map(address => {
    if (!EthAddress.isAddress(address)) {
      throw new Error(`${label} has an invalid address: ${address}.`);
    }
    return EthAddress.fromString(address);
  });
  if (addresses.length === 0) {
    throw new Error(`${label} must include at least one address.`);
  }
  return addresses;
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
