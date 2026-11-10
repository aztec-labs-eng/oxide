import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { seedsDirectory } from '../bridge/parse_bridge_seed.js';
import { rowKeyPattern } from '../forwarding_table/forwarding_table.js';
import { parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import { environmentName, rollupVersionPattern } from '../lib/environment.js';
import { seedName } from '../lib/seed_name.js';
import { parseUnitId } from '../lib/unit_id.js';

// A feature is a set of contracts that serve one or more bridges, or every Portal of the L2, such as a withdrawal
// executor or an escrow factory.
// Its Etherplan project is etherplan/features/<project>. The seed names that project, the L2, the bridges the
// contracts bind (role -> bridge ID), and the other variables of the project.
export type FeatureSeed = {
  project: string;
  rollupVersion: string;
  bridges: Record<string, string>;
  variables: Record<string, string | number | boolean>;
};
// The seed file of a feature. It binds each role to a bridge key of the deployment (role -> key), and the run gives
// the bridge ID of each key.
export type FeatureSeedFile = FeatureSeed;

export const featureProjectPattern = /^[a-z][a-z0-9-]*$/;
export const bridgeRolePattern = /^[a-z][a-zA-Z0-9]{0,31}$/;
const variablePattern = /^[a-z][a-zA-Z0-9]*$/;

// The variables that prepare_feature_inputs writes for each bound bridge, after the role name.
export const bridgeVariableSuffixes = [
  'Portal',
  'PortalCodeHash',
  'Underlying',
  'StablecoinWithdrawalExecutor',
  'FpcFunder',
] as const;

// The variables that prepare_feature_inputs writes for every feature. A seed must not set them.
export const reservedVariables = ['chainId', 'mixer', 'owner', 'rollupVersion', 'rollup'] as const;

export function featureProjectDirectory(project: string): string {
  return path.join(root, 'etherplan/features', project);
}

// The name of a contract that the constructor of `contract` created, after its getter: `<id><Getter>`. A getter in
// capitals, such as SUBSIDY, becomes Subsidy.
export function createdContractName(contract: string, getter: string): string {
  const name = /^[A-Z0-9_]+$/.test(getter)
    ? getter
        .toLowerCase()
        .split('_')
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join('')
    : getter.charAt(0).toUpperCase() + getter.slice(1);
  return `${contract}${name}`;
}

// The Etherplan pin variables of a contract that the feature project deploys with a pinned runtime: `<id>CodeHash`
// for the contract, and `<id><Getter>CodeHash` for each contract that its constructor creates.
export function pinVariable(contract: string, getter?: string): string {
  return `${getter === undefined ? contract : createdContractName(contract, getter)}CodeHash`;
}

export function parseFeatureSeed(value: unknown): FeatureSeed {
  const seed = record(value, 'feature seed');
  const fields = ['project', 'rollupVersion', 'bridges', 'variables'];
  requireValue(
    Object.keys(seed).length === fields.length && fields.every(field => field in seed),
    'feature seed must contain project, rollupVersion, bridges, and variables',
  );
  const project = stringField(seed.project, 'feature project', featureProjectPattern);
  const bridges = Object.fromEntries(
    Object.entries(record(seed.bridges, 'feature bridges'))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, id]) => {
        requireValue(bridgeRolePattern.test(role), `invalid feature bridge role: ${role}`);
        return [role, parseUnitId('bridge', id, `feature bridge ${role}`)];
      }),
  );
  const ids = Object.values(bridges);
  requireValue(new Set(ids).size === ids.length, 'a feature binds a bridge under two roles');
  const generated = new Set<string>([
    ...reservedVariables,
    ...Object.keys(bridges).flatMap(role => bridgeVariableSuffixes.map(suffix => `${role}${suffix}`)),
  ]);
  const variables = Object.fromEntries(
    Object.entries(record(seed.variables, 'feature variables'))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, item]) => {
        requireValue(variablePattern.test(name), `invalid feature variable name: ${name}`);
        requireValue(!generated.has(name), `feature variable ${name} is set by the deployer`);
        requireValue(
          typeof item === 'boolean' ||
            (typeof item === 'number' && Number.isSafeInteger(item)) ||
            typeof item === 'string',
          `feature variable ${name} must be a string, a safe integer, or a boolean`,
        );
        requireValue(
          typeof item !== 'string' || !item.startsWith('PENDING_'),
          `feature variable ${name} is not reviewed`,
        );
        return [name, item as string | number | boolean];
      }),
  );
  return {
    project,
    rollupVersion: stringField(seed.rollupVersion, 'feature rollup version', rollupVersionPattern),
    bridges,
    variables,
  };
}

// The path of the seed file of one feature in one environment.
function featureSeedPath(environment: unknown, featureId: unknown): string {
  return path.join(
    seedsDirectory(),
    stringField(environment, 'environment', environmentName),
    'features',
    `${seedName(environment, parseUnitId('feature', featureId))}.json`,
  );
}

// The variables that a project declares in its root-level .ethp files. Etherplan rejects a variable that a project
// declares but never reads, and one that it does not declare, so prepare_feature_inputs writes only these.
export function declaredVariables(directory: string): Set<string> {
  const names = new Set<string>();
  for (const file of readdirSync(directory).filter(name => name.endsWith('.ethp'))) {
    for (const match of readFileSync(path.join(directory, file), 'utf8').matchAll(/^variable\s+"([^"]+)"/gm)) {
      names.add(match[1]!);
    }
  }
  return names;
}

export const migrationSubsidyConfigVariables = [
  'targetRelayerProfit',
  'maxSubsidyPerOperation',
  'minMigratedAmount',
] as const;

// Validate the migration subsidy settings before apply. The deployer configures the subsidy after apply.
export function parseMigrationSubsidyConfig(variables: FeatureSeed['variables']): Record<string, string> {
  return Object.fromEntries(
    migrationSubsidyConfigVariables.map(name => {
      const value = variables[name];
      requireValue(value !== undefined, `the migration feature seed sets no ${name}`);
      requireValue(
        typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) < 2n ** 128n,
        `feature variable ${name} must be a decimal string that fits uint128`,
      );
      return [name, value];
    }),
  );
}

// Fails unless the seed's project is a feature project in this checkout.
export function requireFeatureProject(seed: FeatureSeed): string {
  const directory = featureProjectDirectory(seed.project);
  requireValue(
    existsSync(path.join(directory, 'main.ethp')),
    `feature project etherplan/features/${seed.project} is missing`,
  );
  return directory;
}

// The seed file of one feature.
export function readFeatureSeedFile(environment: unknown, featureId: unknown): FeatureSeedFile {
  return parseFeatureSeedFile(parseJson(readFileSync(featureSeedPath(environment, featureId)), 'feature seed'));
}

// A feature seed file. A role names a bridge key, such as a forwarding-table row, not a bridge ID.
export function parseFeatureSeedFile(value: unknown): FeatureSeedFile {
  const file = record(value, 'feature seed');
  const keys = record(file.bridges, 'feature bridges');
  for (const [role, key] of Object.entries(keys)) {
    requireValue(
      typeof key === 'string' && rowKeyPattern.test(key),
      `feature bridge ${role} must name a bridge key, not ${String(key)}`,
    );
  }
  // Parse with a stand-in bridge ID for each key, so that the checks stay those of a published seed.
  const stands = Object.fromEntries(Object.entries(keys).map(([role, key]) => [role, `brg-${key as string}`]));
  const seed = parseFeatureSeed({ ...file, bridges: stands });
  return { ...seed, bridges: Object.fromEntries(Object.keys(seed.bridges).map(role => [role, keys[role] as string])) };
}

// The bridge of each key, from `KEY=BRIDGE_ID` pairs separated by commas.
export function parseBridgeKeys(value: string): Record<string, string> {
  const bridges: Record<string, string> = {};
  for (const pair of value.split(',').filter(Boolean)) {
    const [key, id, ...rest] = pair.split('=');
    requireValue(key && id && rest.length === 0 && rowKeyPattern.test(key), `invalid bridge key pair: ${pair}`);
    requireValue(!Object.hasOwn(bridges, key), `bridge key ${key} is named twice`);
    bridges[key] = parseUnitId('bridge', id, `bridge of key ${key}`);
  }
  return bridges;
}

// The seed that a feature deploys: its seed file with the bridge of each key.
export function withFeatureBridges(file: FeatureSeedFile, bridges: Record<string, string>): FeatureSeed {
  const ids = Object.entries(file.bridges).map(([role, key]) => {
    requireValue(
      Object.hasOwn(bridges, key),
      `feature binds bridge key ${key} as ${role}, and the run gives no bridge for it`,
    );
    return [role, bridges[key]!];
  });
  return parseFeatureSeed({ ...file, bridges: Object.fromEntries(ids) });
}
