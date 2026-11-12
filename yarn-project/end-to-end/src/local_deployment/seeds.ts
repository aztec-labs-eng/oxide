import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { type BridgeSeed, LOCAL_SEEDS_ROOT, ROOT } from './config.js';
import { deployerModule } from './etherplan.js';

export type FeatureSeed = {
  project: string;
  rollupVersion: string;
  bridges: Record<string, string>;
  variables: Record<string, string | number | boolean>;
};
type ForwardingSeed = {
  beneficiaryRow: string;
  rows: Record<string, { intents: Record<string, { beneficiaryFee: string; sweepTip: string }> }>;
};
type NameCoreSeed = {
  feeTokenAddress: string;
  feeTokenCodeHash: string;
  registrationMin: string;
  registrationFee: string;
  sweepGasCeilings: Record<string, string>;
};

/** Load the complete selected seed set before any RPC or deployment work. */
export async function loadLocalSeeds(directory: string) {
  const local = realpathSync(LOCAL_SEEDS_ROOT);
  const selected = realpathSync(directory);
  assert(
    selected.startsWith(local + path.sep),
    'Select a local seed folder beneath environments/deployments/seeds/local/',
  );
  const snapshot: Record<string, unknown> = {};
  const readGroup = (group: string) => {
    const folder = path.join(selected, group);
    if (!existsSync(folder)) {return {};}
    assert(!lstatSync(folder).isSymbolicLink(), `Seed folder ${group} must not be a symlink`);
    return Object.fromEntries(
      readdirSync(folder)
        .filter(file => file.endsWith('.json'))
        .sort()
        .map(file => {
          const location = path.join(folder, file);
          assert(/^[a-z0-9][a-z0-9-]*\.json$/.test(file), `Invalid seed filename ${group}/${file}`);
          assert(
            lstatSync(location).isFile() && !lstatSync(location).isSymbolicLink(),
            `${group}/${file} must be a regular seed file`,
          );
          const value = JSON.parse(readFileSync(location, 'utf8'));
          snapshot[`${group}/${file}`] = value;
          return [file.slice(0, -5), value];
        }),
    );
  };
  const one = (group: string) => {
    const entries = Object.entries(readGroup(group));
    assert(entries.length === 1, `Local seeds need exactly one ${group} seed`);
    return entries[0][1];
  };
  const { parseSeedFile } = await deployerModule<{ parseSeedFile(value: unknown): BridgeSeed }>(
    'bridge/parse_bridge_seed.js',
  );
  const { parseFeatureSeedFile, parseMigrationSubsidyConfig, declaredVariables } = await deployerModule<{
    parseFeatureSeedFile(value: unknown): FeatureSeed;
    parseMigrationSubsidyConfig(value: FeatureSeed['variables']): unknown;
    declaredVariables(directory: string): Set<string>;
  }>('feature/feature_seed.js');
  const { parseForwardingTableSeedDocument } = await deployerModule<{
    parseForwardingTableSeedDocument(value: unknown): ForwardingSeed;
  }>('forwarding_table/forwarding_table.js');
  const { parseNameCoreSeedDocument } = await deployerModule<{
    parseNameCoreSeedDocument(value: unknown): NameCoreSeed;
  }>('names/name_core.js');
  const table = parseForwardingTableSeedDocument(one('forwarding-tables'));
  const files = readGroup('bridges');
  const bridges = Object.fromEntries(
    Object.keys(table.rows).map(key => {
      const matches = Object.keys(files).filter(
        id => id === key || id === `brg-${key}` || id.startsWith(`brg-${key}-`),
      );
      assert(
        matches.length === 1,
        `Row ${key} needs exactly one matching bridge seed (${key}.json or brg-${key}-*.json)`,
      );
      const id = matches[0];
      return [key, { id, seed: parseSeedFile(files[id]) }];
    }),
  );
  assert(
    Object.keys(bridges).length === Object.keys(files).length,
    'Every bridge seed must have a forwarding-table row',
  );
  const nameCore = parseNameCoreSeedDocument(one('name-cores'));
  const feeBridgeKey = Object.keys(bridges).find(
    key => bridges[key].seed.deployment.underlyingAddress.toLowerCase() === nameCore.feeTokenAddress.toLowerCase(),
  );
  assert(feeBridgeKey, 'The name-core fee token needs a selected bridge');
  assert(
    nameCore.feeTokenCodeHash.toLowerCase() === bridges[feeBridgeKey].seed.deployment.underlyingCodeHash.toLowerCase(),
    'Name-core and bridge fee-token code hashes differ',
  );
  const features = Object.fromEntries(
    Object.entries(readGroup('features')).map(([id, value]) => {
      const seed = parseFeatureSeedFile(value);
      assert(
        existsSync(path.join(ROOT, 'etherplan/features', seed.project, 'main.ethp')),
        `Missing feature project ${seed.project}`,
      );
      for (const key of Object.values(seed.bridges)) {
        assert(Object.hasOwn(bridges, key), `Feature ${id} requires absent bridge ${key}`);
      }
      const migration =
        seed.project === 'migration' ? (parseMigrationSubsidyConfig(seed.variables) as Record<string, unknown>) : {};
      const declared = declaredVariables(path.join(ROOT, 'etherplan/features', seed.project));
      const unknown = Object.keys(seed.variables).filter(name => !declared.has(name) && !(name in migration));
      assert(unknown.length === 0, `Feature ${id} has undeclared variables: ${unknown.join(', ')}`);
      return [id, seed];
    }),
  );
  readGroup('accounts');
  readGroup('bridge-factories');
  return {
    directory: selected,
    bridges,
    features,
    table,
    nameCore,
    feeBridgeKey,
    snapshot,
    hash: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
  };
}

export type LocalSeeds = Awaited<ReturnType<typeof loadLocalSeeds>>;
