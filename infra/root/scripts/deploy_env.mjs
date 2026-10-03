// Shared reader for deployment SSM values. env.json describes seedable inputs,
// their defaults, and which are secrets; Terraform-owned settings need no catalog entry.
// Environment facts live in deployments/environments/<environment>.json. Values live at
// /oxide/<environment>/deploy/<NAME>; a stack can override any of them at
// /oxide/<environment>/deploy/<stack-id>/<NAME>.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const catalog = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'env.json'), 'utf8'));
export const entries = Object.values(catalog.units).flat();

export const parametersOf = entry => entry.parameters ?? [entry.parameter];
// An entry's fallback names, in the same order as its parameters.
export const defaultsOf = entry => entry.default === undefined ? [] : [entry.default].flat();

const entriesByParameter = new Map(entries.flatMap(entry =>
  parametersOf(entry).map(name => [name, entry])));

export function entryFor(name) {
  const entry = entriesByParameter.get(name);
  if (!entry) throw new Error(`Unknown deployment input: ${name}`);
  return entry;
}

// The facts block for one environment: accountId, region, profile, rootStateBucket, rootStateKey, hostedZoneId, domain, chain.
export function environmentFacts(environment) {
  if (!/^[a-z][a-z0-9-]*$/.test(environment ?? '')) {
    throw new Error('Set TARGET_ENVIRONMENT to the deployment environment');
  }
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'deployments', 'environments', `${environment}.json`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`deployments/environments has no environment ${environment}`);
    throw error;
  }
}

export function environmentPrefix(environment) {
  environmentFacts(environment);
  return catalog.prefix.replace('{environment}', environment);
}

export function checkStackId(stack) {
  if (!stack) return undefined;
  // The unit ID grammar of tools/deploy/src/lib/unit_id.ts; this script runs before that module is built.
  if (!/^[a-z]{1,4}-v[1-9][0-9]*$/.test(stack) || stack.length > 32) throw new Error(`Invalid STACK_ID: ${stack}`);
  return stack;
}

// Legacy prefixes identify a kind when none is supplied. Custom IDs need an explicit kind.
export function stackKind(stack, explicitKind) {
  if (explicitKind) {
    if (!Object.hasOwn(catalog.stacks, explicitKind)) throw new Error(`Unknown stack kind: ${explicitKind}`);
    return explicitKind;
  }
  const kind = Object.entries(catalog.stacks).find(([, prefix]) => stack.startsWith(prefix))?.[0];
  if (!kind) {
    throw new Error(`Pass --kind ${Object.keys(catalog.stacks).join('|')} for custom stack ID ${stack}`);
  }
  return kind;
}

export function parameterPath(environment, stack, name) {
  const prefix = environmentPrefix(environment);
  return stack ? `${prefix}/${stack}/${name}` : `${prefix}/${name}`;
}

export function aws(environment, args) {
  return JSON.parse(execFileSync('aws', [
    ...args, '--region', environmentFacts(environment).region, '--output', 'json', '--no-cli-pager',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

export function checkAccount(environment) {
  const expected = environmentFacts(environment).accountId;
  const actual = aws(environment, ['sts', 'get-caller-identity']).Account;
  if (actual !== expected) {
    throw new Error(`AWS credentials point to account ${actual}, expected ${expected} for ${environment}`);
  }
}

export function getParameters(environment, paths) {
  const found = new Map();
  const unique = [...new Set(paths)];
  for (let index = 0; index < unique.length; index += 10) {
    const result = aws(environment, ['ssm', 'get-parameters', '--with-decryption', '--names', ...unique.slice(index, index + 10)]);
    for (const parameter of result.Parameters ?? []) found.set(parameter.Name, parameter);
  }
  return found;
}

// A name, then the names it defaults to, in lookup order.
function fallbackChain(name) {
  const chain = [name];
  for (let entry = entriesByParameter.get(name); entry?.default !== undefined;) {
    const next = defaultsOf(entry)[parametersOf(entry).indexOf(chain.at(-1))];
    if (!next || chain.includes(next)) throw new Error(`Invalid default for ${chain.at(-1)}`);
    chain.push(next);
    entry = entriesByParameter.get(next);
    if (!entry) throw new Error(`Unknown default deployment input: ${next}`);
  }
  return chain;
}

// Resolve each name from the stack, then the environment, then the same for its defaults.
// Returns Map(name -> { value, secret, path }); a missing optional name is left out.
export function resolve(environment, stack, names) {
  const candidates = name => fallbackChain(name).flatMap(candidate => [
    ...(stack ? [parameterPath(environment, stack, candidate)] : []),
    parameterPath(environment, undefined, candidate),
  ]);
  const found = getParameters(environment, names.flatMap(candidates));
  const values = new Map();
  const missing = [];
  for (const name of names) {
    const requestedEntry = entriesByParameter.get(name);
    const path = candidates(name).find(candidate => found.has(candidate));
    if (!path) {
      if (!requestedEntry?.optional) missing.push(name);
      continue;
    }
    const parameter = found.get(path);
    const sourceEntry = entriesByParameter.get(path.slice(path.lastIndexOf('/') + 1));
    const expectedSecret = Boolean(requestedEntry?.secret || sourceEntry?.secret);
    if (expectedSecret && parameter.Type !== 'SecureString') throw new Error(`${path} holds a secret but is not a SecureString`);
    const secret = expectedSecret || parameter.Type === 'SecureString';
    if (parameter.Value.startsWith('REPLACE_')) throw new Error(`${path} is still a placeholder`);
    values.set(name, { value: parameter.Value, secret, path });
  }
  if (missing.length) {
    const where = stack ? `stack ${stack} or environment ${environment}` : `environment ${environment}`;
    throw new Error(`Missing deployment inputs in SSM for ${where}: ${missing.join(', ')}`);
  }
  return values;
}
