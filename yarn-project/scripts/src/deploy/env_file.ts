import { lstatSync, readFileSync } from 'node:fs';

const ALLOWED_KEYS = new Set([
  'AWS_PROFILE',
  'DEPLOY_VERSION',
  'AZTEC_NODE_URL',
  'ENS_DOMAIN',
  'ENS_REGISTRY',
  'ENS_VERSION',
  'OXIDE_SECRET_L1_RPC_URL',
  'OXIDE_SECRET_ETHERSCAN_API_KEY',
  'OXIDE_SECRET_RESOLVER_DOMAIN_OWNER',
  'OXIDE_SECRET_RESOLVER_CLAIM_FPC_CLASS_ID',
  'OXIDE_SECRET_RESOLVER_CLAIM_FPC_PASSWORD_HASH',
  'OXIDE_SECRET_RESOLVER_CLAIM_FPC_SALT',
  'OXIDE_SECRET_RESOLVER_PIMLICO_API_KEY',
  'OXIDE_SECRET_RESOLVER_PIMLICO_SPONSORSHIP_POLICY_ID',
  'OXIDE_SECRET_RELAYER_PROVER_NODE_URL',
  'FUNDER_KEY',
  'FUNDER_ADDRESS',
]);

export function loadDeploymentEnvFile(file: string): Set<string> {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('env file must be a regular, non-symlink file');
  }
  if (process.getuid && stat.uid !== process.getuid()) {
    throw new Error('env file must be owned by the current user');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error('env file must not be group/world accessible (use chmod 600)');
  }

  const bytes = readFileSync(file);
  if (bytes.includes(0)) {
    throw new Error('env file contains a NUL byte');
  }

  const values = new Map<string, string>();
  for (const [index, line] of bytes.toString('utf8').split('\n').entries()) {
    const number = index + 1;
    if (/^\s*(?:#.*)?$/.test(line)) {
      continue;
    }
    if (line.includes('\r')) {
      throw new Error(`env file line ${number} contains a carriage return`);
    }
    if (/^export\s/.test(line)) {
      throw new Error(`env file line ${number}: export is not allowed`);
    }
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) {
      throw new Error(`env file line ${number} must be KEY=VALUE`);
    }
    const [, key] = match;
    let value = match[2];
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`env file line ${number}: unknown key ${key}`);
    }
    if (values.has(key)) {
      throw new Error(`env file line ${number}: duplicate key ${key}`);
    }

    const quote = value[0];
    if (quote === "'" || quote === '"') {
      if (value.length < 2 || !value.endsWith(quote)) {
        throw new Error(`env file line ${number}: malformed quoting for ${key}`);
      }
      value = value.slice(1, -1);
    } else if (value.endsWith("'") || value.endsWith('"')) {
      throw new Error(`env file line ${number}: malformed quoting for ${key}`);
    }
    if (/[\\$`]/.test(value)) {
      throw new Error(`env file line ${number}: shell expansion and escapes are not allowed for ${key}`);
    }
    values.set(key, value);
  }
  validateDeploymentEnv(values);
  for (const [key, value] of values) {
    if (value) {
      process.env[key] = value;
    } else {
      delete process.env[key];
    }
  }
  return new Set(values.keys());
}

function validateDeploymentEnv(values: ReadonlyMap<string, string>): void {
  validate(values, 'DEPLOY_VERSION', /^[a-z][a-z0-9-]{0,30}$/);
  validate(values, 'AZTEC_NODE_URL', /^https?:\/\/\S+$/);
  validate(values, 'ENS_DOMAIN', /^[^\s.]+(?:\.[^\s.]+)+$/);
  validate(values, 'ENS_REGISTRY', /^0x[0-9a-fA-F]{40}$/);
  validate(values, 'ENS_VERSION', /^(?:v1|v2)$/);
  validate(values, 'FUNDER_KEY', /^0x[0-9a-fA-F]{64}$/);
  validate(values, 'FUNDER_ADDRESS', /^0x[0-9a-fA-F]{40}$/);
}

function validate(values: ReadonlyMap<string, string>, key: string, pattern: RegExp): void {
  const value = values.get(key);
  if (value && !pattern.test(value)) {
    throw new Error(`${key} is invalid`);
  }
}

export function clearLoadedEnvironment(keys: Iterable<string>): void {
  for (const key of keys) {
    delete process.env[key];
  }
}
