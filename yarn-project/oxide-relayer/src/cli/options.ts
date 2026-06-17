import { type EnvVar, enumConfigHelper, getValueFromEnvWithFallback } from '@aztec/foundation/config';
import { schemas } from '@aztec/foundation/schemas';

import { type Command, InvalidArgumentError } from 'commander';

import { RESOLVER_SCOPES, SIGNER_BACKENDS } from './config.js';

const DEFAULT_SQLITE_PATH = '/data/oxide-relayer.sqlite3';
const DEFAULT_LEASE_TTL_MS = 60_000;

export const RELAYER_ENV_VARS = [
  'OXIDE_ENV_REGISTRY_URL',
  'OXIDE_VERSION',
  'L1_RPC_URL',
  'ETHEREUM_HOST',
  'AZTEC_NODE_URL',
  'OXIDE_AZTEC_NODE_URL',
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
  'OXIDE_RELAYER_READ_ONLY',
  'DISABLE_SUBMISSION',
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
    flags: '--read-only [value]',
    description: 'watch and simulate without signing or broadcasting',
    env: 'OXIDE_RELAYER_READ_ONLY',
    defaultValue: false,
    parseVal: value => parseBoolean(value, '--read-only'),
  },
  {
    flags: '--disable-submission [value]',
    description: 'disable L1 signing and broadcasting',
    env: 'DISABLE_SUBMISSION',
    defaultValue: false,
    parseVal: value => parseBoolean(value, 'DISABLE_SUBMISSION'),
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

function parsePositiveInteger(value: string | boolean, label: string): number {
  const result = schemas.Integer.safeParse(value);
  if (!result.success || result.data <= 0) {
    throw new InvalidArgumentError(`${label} must be a positive integer.`);
  }
  return result.data;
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
