// One catalog for deployment inputs. Each infra/env.json has the same vars/secrets shape.
// Entries own an SSM String or Secrets Manager value, or explicitly reference another entry.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const unitKinds = { fleet: 'tee', relayer: 'relayer', 'name-stack': 'resolver' };
const prefixes = { fleet: 'flt-', relayer: 'rly-', 'name-stack': 'ns-' };
export const manifests = Object.fromEntries(['root', 'relayer', 'resolver', 'tee'].map(unit => [
  unit, JSON.parse(readFileSync(join(root, 'infra', unit, 'env.json'), 'utf8')),
]));
export const entries = [];
const byName = new Map();
for (const [unit, manifest] of Object.entries(manifests)) {
  if (manifest.schemaVersion !== 2 || !manifest.vars || !manifest.secrets) {
    throw new Error(`infra/${unit}/env.json must use env schema v2`);
  }
  for (const section of ['vars', 'secrets']) {
    for (const [name, definition] of Object.entries(manifest[section])) {
      const entry = { ...definition, name, unit, section };
      entries.push(entry);
      for (const [alias, field] of [[name, undefined], ...Object.entries(
        definition.fields && !Array.isArray(definition.fields) ? definition.fields : {},
      )]) {
        if (byName.has(alias)) throw new Error(`Duplicate deployment input: ${alias}`);
        byName.set(alias, { entry, field });
      }
    }
  }
}
for (const entry of entries) {
  if (entry.ref && (!byName.has(entry.ref) || byName.get(entry.ref).entry.section !== entry.section)) {
    throw new Error(`Invalid reference for ${entry.name}: ${entry.ref}`);
  }
  if (entry.default && (!byName.has(entry.default) || byName.get(entry.default).entry.section !== entry.section)) {
    throw new Error(`Invalid default for ${entry.name}: ${entry.default}`);
  }
  if (!entry.ref && !['environment', 'unit'].includes(entry.scope)) {
    throw new Error(`Invalid scope for ${entry.name}`);
  }
}

export function entryFor(name) {
  const found = byName.get(name);
  if (!found) throw new Error(`Unknown deployment input: ${name}`);
  return found.entry;
}

export function fieldFor(name) {
  return byName.get(name)?.field;
}

export function environmentFacts(environment) {
  if (!/^[a-z][a-z0-9-]*$/.test(environment ?? '')) {
    throw new Error('Set TARGET_ENVIRONMENT to the deployment environment');
  }
  try {
    return JSON.parse(readFileSync(join(root, 'deployments', 'environments', `${environment}.json`), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`deployments/environments has no environment ${environment}`);
    throw error;
  }
}

export function environmentPrefix(environment) {
  environmentFacts(environment);
  return `/oxide/${environment}/deploy`;
}

export function checkStackId(stack) {
  if (!stack) return undefined;
  if (!/^[a-z]{1,4}-v[1-9][0-9]*$/.test(stack) || stack.length > 32) {
    throw new Error(`Invalid STACK_ID: ${stack}`);
  }
  return stack;
}

export function stackKind(stack, explicitKind) {
  if (explicitKind) {
    if (!Object.hasOwn(unitKinds, explicitKind)) throw new Error(`Unknown stack kind: ${explicitKind}`);
    return explicitKind;
  }
  const kind = Object.entries(prefixes).find(([, prefix]) => stack.startsWith(prefix))?.[0];
  if (!kind) throw new Error(`Pass --kind ${Object.keys(prefixes).join('|')} for custom stack ID ${stack}`);
  return kind;
}

export function parameterPath(environment, stack, name) {
  const entry = entryFor(name);
  if (entry.ref) return parameterPath(environment, stack, entry.ref);
  const prefix = environmentPrefix(environment);
  if (entry.scope === 'unit') {
    if (!stack) throw new Error(`${name} needs STACK_ID`);
    return `${prefix}/${stack}/${entry.name}`;
  }
  return `${prefix}/${entry.name}`;
}

export function secretName(environment, stack, name) {
  const entry = entryFor(name);
  if (entry.ref) return secretName(environment, stack, entry.ref);
  if (entry.section !== 'secrets') throw new Error(`${name} is not a secret`);
  environmentFacts(environment);
  if (entry.scope === 'environment') return `oxide/${environment}/shared/${entry.secretName}`;
  if (!stack) throw new Error(`${name} needs STACK_ID`);
  return `oxide-${entry.unit}-${environment}-${stack}/${entry.secretName}`;
}

export function aws(environment, args) {
  return JSON.parse(execFileSync('aws', [
    ...args, '--region', environmentFacts(environment).region, '--output', 'json', '--no-cli-pager',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

export function awsOrMissing(environment, args) {
  try {
    return aws(environment, args);
  } catch (error) {
    if (/ParameterNotFound|ResourceNotFoundException/.test(String(error.stderr))) return undefined;
    throw error;
  }
}

export function checkAccount(environment) {
  const expected = environmentFacts(environment).accountId;
  const actual = aws(environment, ['sts', 'get-caller-identity']).Account;
  if (actual !== expected) throw new Error(`AWS credentials point to account ${actual}, expected ${expected} for ${environment}`);
}

function readOwned(environment, stack, entry, field) {
  let value;
  let path;
  if (entry.section === 'vars') {
    path = parameterPath(environment, stack, entry.name);
    const parameter = awsOrMissing(environment, ['ssm', 'get-parameter', '--name', path])?.Parameter;
    if (!parameter) return undefined;
    if (parameter.Type !== 'String') throw new Error(`${path} must be an SSM String`);
    value = parameter.Value;
  } else {
    path = secretName(environment, stack, entry.name);
    const secret = awsOrMissing(environment, ['secretsmanager', 'get-secret-value', '--secret-id', path]);
    if (!secret) return undefined;
    if (typeof secret.SecretString !== 'string') throw new Error(`${path} has no SecretString`);
    value = secret.SecretString;
    if (field) {
      try {
        value = JSON.parse(value)[field];
      } catch {
        throw new Error(`${path} is not valid JSON`);
      }
      if (typeof value !== 'string' || !value) throw new Error(`${path} has no ${field} field`);
    }
  }
  if (typeof value !== 'string' || !value || value.startsWith('REPLACE_')) {
    throw new Error(`${path} has an empty or placeholder value`);
  }
  return { value, secret: entry.section === 'secrets', path };
}

function readEntry(environment, stack, name, field, seen = new Set()) {
  if (seen.has(name)) throw new Error(`Circular deployment input reference: ${name}`);
  seen.add(name);
  const entry = entryFor(name);
  const selectedField = field ?? fieldFor(name);
  if (entry.ref) return readEntry(environment, stack, entry.ref, selectedField, seen);
  const own = readOwned(environment, stack, entry, selectedField);
  if (own) return own;
  if (entry.default) return readEntry(environment, stack, entry.default, selectedField, seen);
  if (entry.optional || entry.requiredWhen) return undefined;
  throw new Error(`Missing deployment input: ${name}`);
}

export function resolve(environment, stack, names) {
  const values = new Map();
  for (const name of names) {
    const value = readEntry(environment, stack, name);
    if (value) values.set(name, value);
  }
  return values;
}
