import { type EnvVar, enumConfigHelper, getValueFromEnvWithFallback } from '@aztec/foundation/config';
import { EthAddress } from '@aztec/foundation/eth-address';
import { schemas } from '@aztec/foundation/schemas';

import { type Command, InvalidArgumentError } from 'commander';

import { DEFAULT_DEPOSIT_POLL_INTERVAL_MS } from '../deposits/deposit_relayer.js';
import { DEFAULT_FLASHBOTS_PROTECT_URL } from '../flashbots_protect.js';
import { DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS } from '../l1_operations/l1_operation_relayer.js';
import { RESOLVER_SCOPES, SIGNER_BACKENDS } from './config.js';

const DEFAULT_SQLITE_PATH = '/data/oxide-relayer.sqlite3';
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_GAS_SAFETY_MULTIPLIER = 1.2;
const DEFAULT_SWEEP_RETRY_BACKOFF_MS = 30_000;
const DEFAULT_L1_OPERATIONS_RETRY_BACKOFF_MS = 30_000;
const DEFAULT_L1_OPERATIONS_MAX_RETRIES = 10;
const DEFAULT_L1_TX_TIMEOUT_MS = 60_000;
const DEFAULT_L1_MIN_PRIORITY_FEE_GWEI = 0;

export const RELAYER_ENV_VARS = [
  'OXIDE_ENV_REGISTRY_URL',
  'OXIDE_VERSION',
  'L1_RPC_URL',
  'ETHEREUM_HOST',
  'AZTEC_NODE_URL',
  'OXIDE_AZTEC_NODE_URL',
  'OXIDE_RELAYER_PROVER_NODE_URL',
  'OXIDE_RELAYER_EARLY_PROOF_MIN_PROFIT',
  'OXIDE_RELAYER_EARLY_PROOF_MIN_PROFIT_MARGIN_BPS',
  'OXIDE_RELAYER_EARLY_PROOF_PROVING_COST_PER_CHECKPOINT',
  'OXIDE_RELAYER_MODES',
  'OXIDE_RELAYER_SIGNER',
  'OXIDE_RELAYER_PRIVATE_KEY_ENV',
  'OXIDE_RELAYER_KEYSTORE',
  'OXIDE_RELAYER_KEYSTORE_PASSWORD',
  'OXIDE_RELAYER_KEYSTORE_PASSWORD_FILE',
  'OXIDE_RELAYER_STATE_BACKEND',
  'OXIDE_RELAYER_STATE_PATH',
  'OXIDE_RELAYER_SQLITE_PATH',
  'OXIDE_RELAYER_RESOLVER_SCOPE',
  'OXIDE_RELAYER_RESOLVER_ALLOWLIST',
  'OXIDE_RELAYER_WORKER_ID',
  'OXIDE_RELAYER_LEASE_TTL_MS',
  'OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS',
  'DISABLE_SUBMISSION',
  'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
  'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
  'OXIDE_RELAYER_WITHDRAWAL_START_CHECKPOINT',
  'OXIDE_RELAYER_WITHDRAWAL_MAX_RETRIES',
  'OXIDE_RELAYER_WITHDRAWAL_DEFERRAL_BACKOFF_MS',
  'OXIDE_RELAYER_WITHDRAWAL_MIN_TIP',
  'OXIDE_RELAYER_WITHDRAWAL_MIN_BATCH_PROFIT',
  'OXIDE_RELAYER_WITHDRAWAL_MIN_BATCH_PROFIT_MARGIN_BPS',
  'OXIDE_RELAYER_OPERATION_EXECUTOR',
  'OXIDE_RELAYER_L1_OPERATIONS_POLL_INTERVAL_MS',
  'OXIDE_RELAYER_L1_OPERATIONS_RETRY_BACKOFF_MS',
  'OXIDE_RELAYER_L1_OPERATIONS_MAX_RETRIES',
  'OXIDE_RELAYER_REWARD_RECEIVER',
  'OXIDE_RELAYER_MIN_PROFIT',
  'OXIDE_RELAYER_GAS_SAFETY_MULTIPLIER',
  'OXIDE_RELAYER_MAX_FEE_PER_GAS',
  'OXIDE_RELAYER_ALLOW_UNPROFITABLE',
  'OXIDE_RELAYER_SWEEP_RETRY_BACKOFF_MS',
  'OXIDE_RELAYER_L1_TX_TIMEOUT_MS',
  'OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI',
  'OXIDE_RELAYER_L1_CANCEL_TX_ON_TIMEOUT',
  'OXIDE_RELAYER_USE_FLASHBOTS_PROTECT',
  'OXIDE_RELAYER_PREDICATE_API_KEY',
  'OXIDE_RELAYER_PREDICATE_VERIFICATION_HASH',
  'OXIDE_RELAYER_PREDICATE_CHAIN',
  'OXIDE_RELAYER_PREDICATE_BASE_URL',
  'OXIDE_RELAYER_PREDICATE_TIMEOUT_MS',
] as const;

export type RelayerEnvVar = (typeof RELAYER_ENV_VARS)[number];

export interface CliOptionSpec {
  flags: string;
  description: string;
  env?: RelayerEnvVar;
  fallback?: RelayerEnvVar[];
  defaultValue?: unknown;
  parseVal?: (value: string | boolean) => unknown;
}

export const RUN_OPTIONS: readonly CliOptionSpec[] = [
  { flags: '--env-registry <url>', description: 'env registry URL', env: 'OXIDE_ENV_REGISTRY_URL' },
  { flags: '--version <version>', description: 'env registry version to run', env: 'OXIDE_VERSION' },
  { flags: '--l1-rpc <url>', description: 'L1 RPC URL', env: 'L1_RPC_URL', fallback: ['ETHEREUM_HOST'] },
  {
    flags: '--aztec-node <url>',
    description: 'Aztec node URL',
    env: 'AZTEC_NODE_URL',
    fallback: ['OXIDE_AZTEC_NODE_URL'],
  },
  {
    flags: '--prover-node-url <url>',
    description: 'ProverNode RPC URL used to request early withdrawal proofs',
    env: 'OXIDE_RELAYER_PROVER_NODE_URL',
  },
  {
    flags: '--early-proof-min-profit <amount>',
    description: "minimum partial-epoch proof profit in the price oracle's common quote currency",
    env: 'OXIDE_RELAYER_EARLY_PROOF_MIN_PROFIT',
    parseVal: value => parseNonNegativeIntString(value, 'early proof min profit'),
  },
  {
    flags: '--early-proof-min-profit-margin-bps <bps>',
    description: 'minimum partial-epoch proof profit margin in basis points of the reward value',
    env: 'OXIDE_RELAYER_EARLY_PROOF_MIN_PROFIT_MARGIN_BPS',
    parseVal: value => parseNonNegativeIntString(value, 'early proof min profit margin'),
  },
  {
    flags: '--early-proof-proving-cost-per-checkpoint <amount>',
    description: "off-chain proving cost per checkpoint in the price oracle's common quote currency",
    env: 'OXIDE_RELAYER_EARLY_PROOF_PROVING_COST_PER_CHECKPOINT',
    parseVal: value => parseNonNegativeIntString(value, 'early proof proving cost per checkpoint'),
  },
  {
    flags: '--modes <list>',
    description: 'comma-separated modes',
    env: 'OXIDE_RELAYER_MODES',
    defaultValue: 'deposits,withdrawals',
  },
  {
    flags: '--signer <backend>',
    description: `signer backend (${SIGNER_BACKENDS.join('|')})`,
    env: 'OXIDE_RELAYER_SIGNER',
    parseVal: parseEnum(SIGNER_BACKENDS, 'signer backend'),
  },
  {
    flags: '--private-key-env <name>',
    description: 'env var containing the raw L1 private key',
    env: 'OXIDE_RELAYER_PRIVATE_KEY_ENV',
    defaultValue: 'L1_PRIVATE_KEY',
  },
  { flags: '--keystore <path>', description: 'JSON keystore path', env: 'OXIDE_RELAYER_KEYSTORE' },
  {
    flags: '--keystore-password <password>',
    description: 'JSON keystore password',
    env: 'OXIDE_RELAYER_KEYSTORE_PASSWORD',
  },
  {
    flags: '--keystore-password-file <path>',
    description: 'file containing the JSON keystore password',
    env: 'OXIDE_RELAYER_KEYSTORE_PASSWORD_FILE',
  },
  {
    flags: '--state-backend <backend>',
    description: 'state backend',
    env: 'OXIDE_RELAYER_STATE_BACKEND',
    defaultValue: 'sqlite',
    parseVal: parseEnum(['sqlite'] as const, 'state backend'),
  },
  {
    flags: '--state <path>',
    description: 'state path',
    env: 'OXIDE_RELAYER_STATE_PATH',
    defaultValue: DEFAULT_SQLITE_PATH,
  },
  { flags: '--sqlite-path <path>', description: 'SQLite database path', env: 'OXIDE_RELAYER_SQLITE_PATH' },
  {
    flags: '--resolver-scope <scope>',
    description: `resolver scope (${RESOLVER_SCOPES.join('|')})`,
    env: 'OXIDE_RELAYER_RESOLVER_SCOPE',
    defaultValue: 'all',
    parseVal: parseEnum(RESOLVER_SCOPES, 'resolver scope'),
  },
  {
    flags: '--resolver-allowlist <list>',
    description: 'comma-separated resolver allowlist',
    env: 'OXIDE_RELAYER_RESOLVER_ALLOWLIST',
  },
  { flags: '--worker-id <id>', description: 'worker id for state-store leases', env: 'OXIDE_RELAYER_WORKER_ID' },
  {
    flags: '--lease-ttl-ms <ms>',
    description: 'work lease TTL in milliseconds',
    env: 'OXIDE_RELAYER_LEASE_TTL_MS',
    defaultValue: DEFAULT_LEASE_TTL_MS,
    parseVal: value => parsePositiveInteger(value, 'lease TTL'),
  },
  {
    flags: '--deposit-poll-interval-ms <ms>',
    description: 'interval between deposit relayer poll cycles',
    env: 'OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS',
    defaultValue: DEFAULT_DEPOSIT_POLL_INTERVAL_MS,
    parseVal: value => parsePositiveInteger(value, 'deposit poll interval'),
  },
  {
    flags: '--disable-submission [value]',
    description: 'disable L1 signing and broadcasting',
    env: 'DISABLE_SUBMISSION',
    defaultValue: false,
    parseVal: value => parseBoolean(value, 'DISABLE_SUBMISSION'),
  },
  {
    flags: '--deposit-subsidy-manager <address>',
    description:
      'DepositSubsidyManager for deposit sweeps (defaults from the env registry; required if unpublished and ' +
      'deposits submit)',
    env: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    parseVal: value => parseAddress(value, 'deposit subsidy manager'),
  },
  {
    flags: '--withdrawal-subsidy-manager <address>',
    description:
      'WithdrawalSubsidyManager for Pool withdrawal batches (defaults from the env registry; required if ' +
      'unpublished and withdrawals submit)',
    env: 'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
    parseVal: value => parseAddress(value, 'withdrawal subsidy manager'),
  },
  {
    flags: '--withdrawal-start-checkpoint <n>',
    description: 'fresh-DB withdrawal discovery start checkpoint (ignored once the store has a cursor)',
    env: 'OXIDE_RELAYER_WITHDRAWAL_START_CHECKPOINT',
    parseVal: value => parseNonNegativeInteger(value, 'withdrawal start checkpoint'),
  },
  {
    flags: '--withdrawal-max-retries <n>',
    description: 'times a withdrawal job may be re-queued after a failed build or submission before it is dropped',
    env: 'OXIDE_RELAYER_WITHDRAWAL_MAX_RETRIES',
    parseVal: value => parseNonNegativeInteger(value, 'withdrawal max retries'),
  },
  {
    flags: '--withdrawal-deferral-backoff-ms <ms>',
    description: 'how long an unprofitable withdrawal batch is held out of re-pricing before the next attempt',
    env: 'OXIDE_RELAYER_WITHDRAWAL_DEFERRAL_BACKOFF_MS',
    parseVal: value => parseNonNegativeInteger(value, 'withdrawal deferral backoff ms'),
  },
  {
    flags: '--withdrawal-min-tip <amount>',
    description:
      'minimum per-withdrawal tip in portal token base units; withdrawals tipping less are parked until restart',
    env: 'OXIDE_RELAYER_WITHDRAWAL_MIN_TIP',
    parseVal: value => parseNonNegativeIntString(value, 'withdrawal min tip'),
  },
  {
    flags: '--withdrawal-min-batch-profit <amount>',
    description: "minimum withdrawal batch profit in the price oracle's common quote currency",
    env: 'OXIDE_RELAYER_WITHDRAWAL_MIN_BATCH_PROFIT',
    parseVal: value => parseNonNegativeIntString(value, 'withdrawal min batch profit'),
  },
  {
    flags: '--withdrawal-min-batch-profit-margin-bps <bps>',
    description: 'minimum withdrawal batch profit margin in basis points of the reward value (0-9999)',
    env: 'OXIDE_RELAYER_WITHDRAWAL_MIN_BATCH_PROFIT_MARGIN_BPS',
    parseVal: value => parseBps(value, 'withdrawal min batch profit margin'),
  },
  {
    flags: '--operation-executor <address>',
    description: 'OperationExecutor for broadcast L1 operations (defaults to the env registry entry)',
    env: 'OXIDE_RELAYER_OPERATION_EXECUTOR',
    parseVal: value => parseAddress(value, 'operation executor'),
  },
  {
    flags: '--l1-operations-poll-interval-ms <ms>',
    description: 'interval between L1 operation poll cycles',
    env: 'OXIDE_RELAYER_L1_OPERATIONS_POLL_INTERVAL_MS',
    defaultValue: DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS,
    parseVal: value => parsePositiveInteger(value, 'L1 operations poll interval'),
  },
  {
    flags: '--l1-operations-retry-backoff-ms <ms>',
    description: 'backoff before re-checking a deferred L1 operation',
    env: 'OXIDE_RELAYER_L1_OPERATIONS_RETRY_BACKOFF_MS',
    defaultValue: DEFAULT_L1_OPERATIONS_RETRY_BACKOFF_MS,
    parseVal: value => parsePositiveInteger(value, 'L1 operations retry backoff'),
  },
  {
    flags: '--l1-operations-max-retries <n>',
    description: 'failed executor simulations before an L1 operation is dropped',
    env: 'OXIDE_RELAYER_L1_OPERATIONS_MAX_RETRIES',
    defaultValue: DEFAULT_L1_OPERATIONS_MAX_RETRIES,
    parseVal: value => parsePositiveInteger(value, 'L1 operations max retries'),
  },
  {
    flags: '--reward-receiver <address>',
    description: 'address credited the sweep reward (defaults to the signer address)',
    env: 'OXIDE_RELAYER_REWARD_RECEIVER',
    parseVal: value => parseAddress(value, 'reward receiver'),
  },
  {
    flags: '--min-profit <amount>',
    description: "minimum sweep profit in the price oracle's common quote currency",
    env: 'OXIDE_RELAYER_MIN_PROFIT',
    defaultValue: '0',
    parseVal: value => parseNonNegativeIntString(value, 'min profit'),
  },
  {
    flags: '--gas-safety-multiplier <number>',
    description: 'multiplier applied to the simulated gas estimate',
    env: 'OXIDE_RELAYER_GAS_SAFETY_MULTIPLIER',
    defaultValue: DEFAULT_GAS_SAFETY_MULTIPLIER,
    parseVal: value => parseMultiplier(value, 'gas safety multiplier'),
  },
  {
    flags: '--max-fee-per-gas <wei>',
    description: 'ceiling on maxFeePerGas in wei; sweeps and L1 operations above it are deferred',
    env: 'OXIDE_RELAYER_MAX_FEE_PER_GAS',
    parseVal: value => parseNonNegativeIntString(value, 'max fee per gas'),
  },
  {
    flags: '--l1-tx-timeout-ms <ms>',
    description: 'how long an L1 submission may stay unmined before timeout handling',
    env: 'OXIDE_RELAYER_L1_TX_TIMEOUT_MS',
    defaultValue: DEFAULT_L1_TX_TIMEOUT_MS,
    parseVal: value => parsePositiveInteger(value, 'L1 tx timeout'),
  },
  {
    flags: '--l1-min-priority-fee-gwei <gwei>',
    description: 'floor on the priority fee (gwei) for L1 submissions',
    env: 'OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI',
    defaultValue: DEFAULT_L1_MIN_PRIORITY_FEE_GWEI,
    parseVal: value => parseNonNegativeFloat(value, 'L1 min priority fee'),
  },
  {
    flags: '--l1-cancel-tx-on-timeout [value]',
    description: 'cancel (same-nonce self-transfer) an L1 submission that hits the timeout',
    env: 'OXIDE_RELAYER_L1_CANCEL_TX_ON_TIMEOUT',
    defaultValue: true,
    parseVal: value => parseBoolean(value, 'OXIDE_RELAYER_L1_CANCEL_TX_ON_TIMEOUT'),
  },
  {
    flags: '--fp, --use-flashbots-protect [url]',
    description:
      'submit L1 transactions through Flashbots Protect instead of --l1-rpc.' +
      'Optionally pass a URL to use instead of the public endpoint; see https://docs.flashbots.net/flashbots-protect/settings-guide',
    env: 'OXIDE_RELAYER_USE_FLASHBOTS_PROTECT',
    defaultValue: false,
    parseVal: value => parseFlashbotsProtectUrl(value, 'OXIDE_RELAYER_USE_FLASHBOTS_PROTECT'),
  },
  {
    flags: '--allow-unprofitable [value]',
    description: 'submit sweeps and withdrawal batches even when unprofitable',
    env: 'OXIDE_RELAYER_ALLOW_UNPROFITABLE',
    defaultValue: false,
    parseVal: value => parseBoolean(value, 'OXIDE_RELAYER_ALLOW_UNPROFITABLE'),
  },
  {
    flags: '--sweep-retry-backoff-ms <ms>',
    description: 'backoff before re-checking a deferred sweep target',
    env: 'OXIDE_RELAYER_SWEEP_RETRY_BACKOFF_MS',
    defaultValue: DEFAULT_SWEEP_RETRY_BACKOFF_MS,
    parseVal: value => parsePositiveInteger(value, 'sweep retry backoff'),
  },
  {
    flags: '--predicate-api-key <key>',
    description: 'Predicate API key; setting it (with verification hash and chain) enables sanctions screening',
    env: 'OXIDE_RELAYER_PREDICATE_API_KEY',
  },
  {
    flags: '--predicate-verification-hash <hash>',
    description: 'Predicate managed policy id sent as verification_hash',
    env: 'OXIDE_RELAYER_PREDICATE_VERIFICATION_HASH',
  },
  {
    flags: '--predicate-chain <name>',
    description: 'Predicate chain name, e.g. ethereum-mainnet',
    env: 'OXIDE_RELAYER_PREDICATE_CHAIN',
  },
  {
    flags: '--predicate-base-url <url>',
    description: 'Predicate API base URL (defaults to the public endpoint)',
    env: 'OXIDE_RELAYER_PREDICATE_BASE_URL',
  },
  {
    flags: '--predicate-timeout-ms <ms>',
    description: 'per-request timeout for Predicate screening',
    env: 'OXIDE_RELAYER_PREDICATE_TIMEOUT_MS',
    parseVal: value => parsePositiveInteger(value, 'predicate timeout'),
  },
];

/** Apply the relayer's declarative option table to a Commander command. */
export function addOptions(command: Command, options: readonly CliOptionSpec[]): void {
  for (const opt of options) {
    const defaultValue = getDefaultOrEnvValue(opt);
    if (opt.parseVal) {
      command.option(opt.flags, optionDescription(opt), opt.parseVal, defaultValue);
    } else if (defaultValue !== undefined) {
      command.option(opt.flags, optionDescription(opt), defaultValue as string | boolean | string[]);
    } else {
      command.option(opt.flags, optionDescription(opt));
    }
  }
}

function getDefaultOrEnvValue(opt: CliOptionSpec): unknown {
  return getValueFromEnvWithFallback(
    asAztecEnvVar(opt.env),
    opt.parseVal,
    opt.defaultValue,
    asAztecEnvVars(opt.fallback),
  );
}

function optionDescription(opt: CliOptionSpec): string {
  const details = [opt.env ? `$${opt.env}` : undefined, ...(opt.fallback ?? []).map(name => `$${name}`)].filter(
    Boolean,
  );
  return details.length === 0 ? opt.description : `${opt.description} (${details.join(', ')})`;
}

function parseBoolean(value: string | boolean, source: string): boolean {
  const result = schemas.Boolean.safeParse(value);
  if (!result.success) {
    throw new InvalidArgumentError(`${source} must be one of: true, false, 1, 0.`);
  }
  return result.data;
}

/** "true"/"false" toggle the public Flashbots Protect URL; any other value is used as a URL override. */
function parseFlashbotsProtectUrl(value: string | boolean, source: string): string | boolean {
  const asBoolean = schemas.Boolean.safeParse(value);
  if (asBoolean.success) {
    return asBoolean.data ? DEFAULT_FLASHBOTS_PROTECT_URL : false;
  }
  if (typeof value !== 'string') {
    throw new InvalidArgumentError(`${source} must be "true", "false", or a URL.`);
  }
  try {
    new URL(value);
  } catch {
    throw new InvalidArgumentError(`${source} must be "true", "false", or a URL.`);
  }
  return value;
}

function parsePositiveInteger(value: string | boolean, label: string): number {
  const result = schemas.Integer.safeParse(value);
  if (!result.success || result.data <= 0) {
    throw new InvalidArgumentError(`${label} must be a positive integer.`);
  }
  return result.data;
}

function parseNonNegativeInteger(value: string | boolean, label: string): number {
  const result = schemas.Integer.safeParse(value);
  if (!result.success || result.data < 0) {
    throw new InvalidArgumentError(`${label} must be a non-negative integer.`);
  }
  return result.data;
}

/** A profit margin of 100% or more can never be met (profit is always below the reward), so cap bps below 10000. */
function parseBps(value: string | boolean, label: string): number {
  const result = schemas.Integer.safeParse(value);
  if (!result.success || result.data < 0 || result.data >= 10_000) {
    throw new InvalidArgumentError(`${label} must be an integer between 0 and 9999.`);
  }
  return result.data;
}

/** Validate a non-negative integer and return it as a string (bigint defaults crash Commander help). */
function parseNonNegativeIntString(value: string | boolean, label: string): string {
  if (typeof value === 'boolean') {
    throw new InvalidArgumentError(`${label} must be a non-negative integer.`);
  }
  const trimmed = value.trim();
  let parsed: bigint;
  try {
    parsed = BigInt(trimmed);
  } catch {
    throw new InvalidArgumentError(`${label} must be a non-negative integer.`);
  }
  if (parsed < 0n) {
    throw new InvalidArgumentError(`${label} must be a non-negative integer.`);
  }
  return parsed.toString();
}

function parseNonNegativeFloat(value: string | boolean, label: string): number {
  const parsed = typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new InvalidArgumentError(`${label} must be a non-negative number.`);
  }
  return parsed;
}

function parseMultiplier(value: string | boolean, label: string): number {
  const parsed = typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new InvalidArgumentError(`${label} must be a number >= 1.`);
  }
  return parsed;
}

function parseAddress(value: string | boolean, label: string): string {
  if (typeof value !== 'string') {
    throw new InvalidArgumentError(`${label} must be an Ethereum address.`);
  }
  try {
    return EthAddress.fromString(value).toString();
  } catch {
    throw new InvalidArgumentError(`${label} must be a valid Ethereum address.`);
  }
}

function parseEnum<const T extends readonly string[]>(
  values: T,
  label: string,
): (value: string | boolean) => T[number] {
  const parse = enumConfigHelper([...values]).parseEnv!;
  return value => {
    if (typeof value !== 'string') {
      throw new InvalidArgumentError(`invalid ${label} '${String(value)}'. Expected one of: ${values.join(', ')}.`);
    }
    try {
      return parse(value) as T[number];
    } catch {
      throw new InvalidArgumentError(`invalid ${label} '${value}'. Expected one of: ${values.join(', ')}.`);
    }
  };
}

function asAztecEnvVar(name: RelayerEnvVar | undefined): EnvVar | undefined {
  return name as EnvVar | undefined;
}

function asAztecEnvVars(names: readonly RelayerEnvVar[] | undefined): EnvVar[] | undefined {
  return names?.map(name => name as EnvVar);
}
