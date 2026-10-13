// Resolve deployment parameters and secrets declared by infra/*/env.json.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { root } from './commands.js';
import { maxUnitIdLength, unitIdPattern } from './unit_id.js';

export type Section = 'vars' | 'secrets';
export type Entry = {
  name: string;
  unit: string;
  section: Section;
  // `l2` values belong to one L2, keyed by its rollup version, and usually fall back to an environment value.
  scope?: 'environment' | 'unit' | 'l2';
  ref?: string;
  default?: string;
  fields?: string[] | Record<string, string>;
  secretName?: string;
  managedBy?: string;
  kind?: string;
  value?: string;
  username?: string;
  optional?: boolean;
  requiredWhen?: string;
};
type Manifest = {
  schemaVersion: number;
  vars: Record<string, Omit<Entry, 'name' | 'unit' | 'section'>>;
  secrets: Record<string, Omit<Entry, 'name' | 'unit' | 'section'>>;
};
type Profile = { accountId: string; region: string; profile?: string; ssmRoot: string };
export type LoadedValue = { value: string; secret: boolean; path: string };

export const unitKinds: Record<string, string> = { fleet: 'tee', relayer: 'relayer', operator: 'resolver' };
const prefixes = { fleet: 'flt-', relayer: 'rly-', operator: 'rop-' };
const units = ['root', 'relayer', 'resolver', 'tee'];
export const manifests = Object.fromEntries(
  units.map(unit => [unit, JSON.parse(readFileSync(path.join(root, 'infra', unit, 'env.json'), 'utf8')) as Manifest]),
) as Record<string, Manifest>;
export const entries: Entry[] = [];
const byName = new Map<string, { entry: Entry; field?: string }>();
for (const [unit, manifest] of Object.entries(manifests)) {
  if (manifest.schemaVersion !== 2 || !manifest.vars || !manifest.secrets) {
    throw new Error(`infra/${unit}/env.json must use env schema v2`);
  }
  for (const section of ['vars', 'secrets'] as const) {
    for (const [name, definition] of Object.entries(manifest[section])) {
      const entry: Entry = { ...definition, name, unit, section };
      entries.push(entry);
      const aliases: [string, string | undefined][] = [
        [name, undefined],
        ...Object.entries(definition.fields && !Array.isArray(definition.fields) ? definition.fields : {}),
      ];
      for (const [alias, field] of aliases) {
        if (byName.has(alias)) throw new Error(`Duplicate deployment input: ${alias}`);
        byName.set(alias, { entry, field });
      }
    }
  }
}
for (const entry of entries) {
  if (entry.ref && (!byName.has(entry.ref) || byName.get(entry.ref)!.entry.section !== entry.section)) {
    throw new Error(`Invalid reference for ${entry.name}: ${entry.ref}`);
  }
  if (entry.default && (!byName.has(entry.default) || byName.get(entry.default)!.entry.section !== entry.section)) {
    throw new Error(`Invalid default for ${entry.name}: ${entry.default}`);
  }
  if (!entry.ref && !['environment', 'unit', 'l2'].includes(entry.scope ?? '')) {
    throw new Error(`Invalid scope for ${entry.name}`);
  }
}

export function entryFor(name: string): Entry {
  const found = byName.get(name);
  if (!found) throw new Error(`Unknown deployment input: ${name}`);
  return found.entry;
}

function fieldFor(name: string): string | undefined {
  return byName.get(name)?.field;
}

export function environmentFacts(environment: string | undefined): Profile {
  if (!/^[a-z][a-z0-9-]*$/.test(environment ?? '')) {
    throw new Error('Set TARGET_ENVIRONMENT to the deployment environment');
  }
  try {
    return JSON.parse(
      readFileSync(path.join(root, 'environments', 'profiles', `${environment}.json`), 'utf8'),
    ) as Profile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`environments/profiles has no environment ${environment}`);
    }
    throw error;
  }
}

export function environmentSsmRoot(environment: string): string {
  const root = environmentFacts(environment).ssmRoot;
  if (typeof root !== 'string' || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(root)) {
    throw new Error(`Invalid SSM root for ${environment}`);
  }
  return `${root}/${environment}`;
}

export function environmentPrefix(environment: string): string {
  return `${environmentSsmRoot(environment)}/deploy`;
}

export function checkUnitId(unitId: string | undefined): string | undefined {
  if (!unitId) return undefined;
  if (!unitIdPattern.test(unitId) || unitId.length > maxUnitIdLength) throw new Error(`Invalid UNIT_ID: ${unitId}`);
  return unitId;
}

export function unitKind(unitId: string, explicitKind?: string): string {
  if (explicitKind) {
    if (!Object.hasOwn(unitKinds, explicitKind)) throw new Error(`Unknown unit kind: ${explicitKind}`);
    return explicitKind;
  }
  const kind = Object.entries(prefixes).find(([, prefix]) => unitId.startsWith(prefix))?.[0];
  if (!kind) throw new Error(`Pass --kind ${Object.keys(prefixes).join('|')} for custom unit ID ${unitId}`);
  return kind;
}

export function checkRollupVersion(rollupVersion: string | undefined): string | undefined {
  if (!rollupVersion) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(rollupVersion)) throw new Error(`Invalid ROLLUP_VERSION: ${rollupVersion}`);
  return rollupVersion;
}

export function parameterPath(environment: string, unitId: string | undefined, name: string, l2?: string): string {
  const entry = entryFor(name);
  if (entry.ref) return parameterPath(environment, unitId, entry.ref, l2);
  const prefix = environmentPrefix(environment);
  if (entry.scope === 'unit') {
    if (!unitId) throw new Error(`${name} needs UNIT_ID`);
    return `${prefix}/${unitId}/${entry.name}`;
  }
  if (entry.scope === 'l2') {
    if (!l2) throw new Error(`${name} needs ROLLUP_VERSION`);
    return `${prefix}/l2/${checkRollupVersion(l2)}/${entry.name}`;
  }
  return `${prefix}/${entry.name}`;
}

export function secretName(environment: string, unitId: string | undefined, name: string): string {
  const entry = entryFor(name);
  if (entry.ref) return secretName(environment, unitId, entry.ref);
  if (entry.section !== 'secrets') throw new Error(`${name} is not a secret`);
  environmentFacts(environment);
  if (entry.scope === 'environment') return `oxide/${environment}/shared/${entry.secretName}`;
  if (!unitId) throw new Error(`${name} needs UNIT_ID`);
  return `oxide-${entry.unit}-${environment}-${unitId}/${entry.secretName}`;
}

export function aws<T = Record<string, unknown>>(environment: string, args: string[]): T {
  return JSON.parse(
    execFileSync(
      'aws',
      [...args, '--region', environmentFacts(environment).region, '--output', 'json', '--no-cli-pager'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  ) as T;
}

export function awsOrMissing<T = Record<string, unknown>>(environment: string, args: string[]): T | undefined {
  try {
    return aws<T>(environment, args);
  } catch (error) {
    if (/ParameterNotFound|ResourceNotFoundException/.test(String((error as { stderr?: unknown }).stderr)))
      return undefined;
    throw error;
  }
}

export function checkAccount(environment: string): void {
  const expected = environmentFacts(environment).accountId;
  const actual = aws<{ Account: string }>(environment, ['sts', 'get-caller-identity']).Account;
  if (actual !== expected)
    throw new Error(`AWS credentials point to account ${actual}, expected ${expected} for ${environment}`);
}

function readOwned(
  environment: string,
  unitId: string | undefined,
  entry: Entry,
  field?: string,
  l2?: string,
): LoadedValue | undefined {
  let value: unknown;
  let location: string;
  if (entry.section === 'vars') {
    location = parameterPath(environment, unitId, entry.name, l2);
    const parameter = awsOrMissing<{ Parameter?: { Type?: string; Value?: string } }>(environment, [
      'ssm',
      'get-parameter',
      '--name',
      location,
    ])?.Parameter;
    if (!parameter) return undefined;
    if (parameter.Type !== 'String') throw new Error(`${location} must be an SSM String`);
    value = parameter.Value;
  } else {
    location = secretName(environment, unitId, entry.name);
    const secret = awsOrMissing<{ SecretString?: string }>(environment, [
      'secretsmanager',
      'get-secret-value',
      '--secret-id',
      location,
    ]);
    if (!secret) return undefined;
    if (typeof secret.SecretString !== 'string') throw new Error(`${location} has no SecretString`);
    value = secret.SecretString;
    if (field) {
      try {
        value = (JSON.parse(value as string) as Record<string, unknown>)[field];
      } catch {
        throw new Error(`${location} is not valid JSON`);
      }
      if (typeof value !== 'string' || !value) throw new Error(`${location} has no ${field} field`);
    }
  }
  if (typeof value !== 'string' || !value || value.startsWith('REPLACE_')) {
    throw new Error(`${location} has an empty or placeholder value`);
  }
  return { value, secret: entry.section === 'secrets', path: location };
}

function readEntry(
  environment: string,
  unitId: string | undefined,
  name: string,
  field?: string,
  seen = new Set<string>(),
  l2?: string,
): LoadedValue | undefined {
  if (seen.has(name)) throw new Error(`Circular deployment input reference: ${name}`);
  seen.add(name);
  const entry = entryFor(name);
  const selectedField = field ?? fieldFor(name);
  if (entry.ref) return readEntry(environment, unitId, entry.ref, selectedField, seen, l2);
  const own = readOwned(environment, unitId, entry, selectedField, l2);
  if (own) return own;
  if (entry.default) return readEntry(environment, unitId, entry.default, selectedField, seen, l2);
  if (entry.optional || entry.requiredWhen) return undefined;
  throw new Error(`Missing deployment input: ${name}`);
}

export function resolve(
  environment: string,
  unitId: string | undefined,
  names: string[],
  l2?: string,
): Map<string, LoadedValue> {
  const values = new Map<string, LoadedValue>();
  for (const name of names) {
    const value = readEntry(environment, unitId, name, undefined, new Set<string>(), l2);
    if (value) values.set(name, value);
  }
  return values;
}
