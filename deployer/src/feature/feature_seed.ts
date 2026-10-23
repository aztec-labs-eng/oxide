import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { seedsDirectory } from '../bridge/parse_bridge_seed.js';
import { record, requireValue, root, stringField } from '../lib/commands.js';
import { environmentName, rollupVersionPattern } from '../lib/environment.js';
import { parseUnitId } from '../lib/unit_id.js';

// A feature is a set of contracts that serve one or more bridges, such as a withdrawal executor or an escrow factory.
// Its Etherplan project is etherplan/features/<project>. The seed names that project, the L2, the bridges the
// contracts bind (by role), and the other variables of the project.
export type FeatureSeed = {
  project: string;
  rollupVersion: string;
  bridges: Record<string, string>;
  variables: Record<string, string | number | boolean>;
};

export const featureProjectPattern = /^[a-z][a-z0-9-]*$/;
export const bridgeRolePattern = /^[a-z][a-zA-Z0-9]{0,31}$/;
const variablePattern = /^[a-z][a-zA-Z0-9]*$/;

// The variables that prepare_feature_inputs writes for each bound bridge, after the role name.
export const bridgeVariableSuffixes = [
  'Portal',
  'PortalCodeHash',
  'Underlying',
  'PlainWithdrawalExecutor',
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

// The checked-in seed of one feature in one environment.
export function featureSeedFile(environment: unknown, featureId: unknown): string {
  return path.join(
    seedsDirectory(),
    stringField(environment, 'environment', environmentName),
    'features',
    `${parseUnitId('feature', featureId)}.json`,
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

// The variables that the project's configure.sh reads, each declared on a line `# variable "<name>"`, or
// `# variable "<name>" uint128` for a decimal string that fits uint128. deploy_feature runs that script after apply,
// for what Etherplan cannot do, such as a call to a contract that another contract created. A project without the
// script declares none.
export type ConfigureType = 'uint128' | undefined;
export function configureVariables(directory: string): Map<string, ConfigureType> {
  const file = path.join(directory, 'configure.sh');
  if (!existsSync(file)) return new Map();
  return new Map(
    [...readFileSync(file, 'utf8').matchAll(/^# variable "([^"]+)"(?: (uint128))?$/gm)].map(match => [
      match[1]!,
      match[2] as ConfigureType,
    ]),
  );
}

// Fails unless `values` sets every configure variable, with a value of its type. prepare_feature_inputs checks this
// before anything deploys, so a bad seed stops before apply and not in configure.sh.
export function requireConfigureValues(
  configured: Map<string, ConfigureType>,
  values: Map<string, string | number | boolean>,
): void {
  for (const [name, type] of configured) {
    const value = values.get(name);
    requireValue(value !== undefined, `the feature seed sets no ${name}, which configure.sh reads`);
    if (type === 'uint128') {
      requireValue(
        typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) < 2n ** 128n,
        `feature variable ${name} must be a decimal string that fits uint128`,
      );
    }
  }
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
