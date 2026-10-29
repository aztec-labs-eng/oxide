import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type BridgeSeedFile, readSeedFile } from '../bridge/parse_bridge_seed.js';
import {
  bridgeFactorySeedBytes,
  bridgeFactorySeedFile,
  parseBridgeFactorySeedDocument,
} from '../bridge_factory/parse_bridge_factory_seed.js';
import { hostMeasurement } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { type DeploymentType, entryUnit } from '../composer/compose_deployment.js';
import { publicReleasePrefix, readPublic } from '../composer/publish_deployment_manifest.js';
import { type FeatureSeedFile, readFeatureSeedFile } from '../feature/feature_seed.js';
import {
  type ForwardingTableSeed,
  type RowIntents,
  forwardingTableSeedFile,
  forwardingTableUnit,
  parseForwardingTableSeedDocument,
  rowKeyPattern,
} from '../forwarding_table/forwarding_table.js';
import { parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment, environmentName, hashedUnitIds } from '../lib/environment.js';
import { l1Rpc } from '../lib/l2.js';
import { seedName } from '../lib/seed_name.js';
import { maxUnitIdLength, parseUnitId, unitIdPattern } from '../lib/unit_id.js';
import { canonicalSha256, readCurrent, readRecord, s3Store } from '../lib/unit_record.js';
import { readAccountsSeed } from '../names/accounts.js';
import { domainOwner, nameOwner, resolverOperator } from '../names/common.js';

// The nightly deployment of an environment, from the `nightly` object of its profile. The environment has hashed unit
// IDs (seed_name.ts), and its seeds have names without a tag: bfc, brg-<row> (brg for a bridge deployment), ftb,
// fea-<key>, acc and nc.
export type NightlyConfig = {
  deploymentType: DeploymentType;
  channel: boolean;
  features: string[];
};

// The environment settings that the names units are fixed to, and the accounts seed when the accounts adopt existing
// contracts.
export type NameSettings = {
  owner: string;
  domainOwner: string;
  operator: string;
  accountsSeedSha256: string | null;
};

// The build outputs and the measurement that the fixed values of the units come from.
export type CodeDigests = {
  pcr0: string;
  bridgeFactory: string;
  tokenClassId: string;
  channel: string;
  broadcasterClassId: string;
  forwardingTable: string;
};

// The deployment that the environment serves now, and its forwarding table.
export type PreviousDeployment = {
  id: string;
  deploymentType: DeploymentType;
  accounts: string | null;
  // Bridge ID by row key; the one bridge of a bridge deployment has the key `bridge`.
  bridges: Record<string, string>;
  features: string[];
  forwardingTable: PreviousForwardingTable | null;
};

export type PreviousForwardingTable = {
  id: string;
  rollupVersion: string;
  rows: Record<string, { bridge: string; intents: RowIntents }>;
  // Whether the live table runs the code of this build.
  codeMatches: boolean;
};

export type NightlySeeds = {
  bridgeFactory: unknown;
  bridges: Record<string, BridgeSeedFile>;
  forwardingTable: ForwardingTableSeed | null;
  features: Record<string, FeatureSeedFile>;
  // Only for an app.
  names: NameSettings | null;
};

export type NightlyPlan = {
  unitTag: string;
  deploymentType: DeploymentType;
  channel: boolean;
  bridgeFactoryId: string;
  // Bridge ID by row key; the one bridge of a bridge deployment has the key `bridge`.
  bridgeIds: Record<string, string>;
  fleetId: string;
  channelId: string;
  forwardingTableId: string | null;
  accountsId: string | null;
  nameCoreId: string | null;
  operatorId: string | null;
  featureIds: Record<string, string>;
  deploymentId: string;
};

// Deploy Oxide needs a unit tag, but a nightly run sets every unit ID, so the tag names no unit.
const nightlyUnitTag = 'nightly';
const featureKeyPattern = /^[a-z][a-z0-9]{0,11}$/;

export function parseNightlyConfig(value: unknown, what: string): NightlyConfig {
  const config = record(value, what);
  const known = ['deploymentType', 'channel', 'features'];
  const unknown = Object.keys(config).filter(key => !known.includes(key));
  requireValue(unknown.length === 0, `${what} has unknown fields: ${unknown.join(', ')}`);
  requireValue(
    config.deploymentType === 'oxide-app' || config.deploymentType === 'oxide-bridge',
    `${what}.deploymentType must be oxide-app or oxide-bridge`,
  );
  const deploymentType = config.deploymentType as DeploymentType;
  requireValue(config.channel === undefined || typeof config.channel === 'boolean', `${what}.channel must be a boolean`);
  requireValue(
    deploymentType === 'oxide-bridge' || config.channel === undefined,
    `${what}.channel is for oxide-bridge; an app always has a channel`,
  );
  const features = config.features ?? [];
  requireValue(
    Array.isArray(features) && features.every(key => typeof key === 'string' && featureKeyPattern.test(key)),
    `${what}.features must be a list of feature keys`,
  );
  requireValue(new Set(features).size === features.length, `${what}.features lists a key twice`);
  return {
    deploymentType,
    channel: deploymentType === 'oxide-app' || config.channel === true,
    features: [...(features as string[])].sort(),
  };
}

// The ID of a unit that is replaced only when one of its fixed inputs changes: its seed name and a digest of them.
function hashedId(seed: string, inputs: unknown): string {
  const id = `${seed}-${canonicalSha256(inputs).slice(0, 8)}`;
  requireValue(unitIdPattern.test(id) && id.length <= maxUnitIdLength, `${id} is not a valid unit ID`);
  return id;
}

function sameIntents(a: RowIntents, b: RowIntents | undefined): boolean {
  return canonicalSha256(a) === canonicalSha256(b ?? null);
}

// Chooses the unit IDs of one nightly run. A unit keeps its ID while the values that are fixed for the life of the ID
// stay the same, and gets a new ID when one of them changes:
// - The bridge factory, from the PCR0, the code of the contracts it deploys, and its seed.
// - Each bridge, from its bridge factory, the deployment and token sections of its seed, and the token class ID.
// - The fleet, from its bridge factory.
// - The channel, from its L2 and the code of its executor and broadcaster.
// - Each feature, from its project, its L2 and its bridges.
// - The forwarding table, from its code, its L2, and the bridge and fees of each row. The current table stays while
//   the run only adds rows or intents to it, as the table is append-only.
// - The deployment, from its accounts, bridges and features. The current deployment stays while the run only adds
//   bridges or features to it.
// - The accounts, from their owner, their domain owner and the contracts that their seed adopts.
// - The name-core, from its accounts and its initial beneficiary, the name owner.
// - The resolver operator, from its accounts and the operator address.
export function planNightlyIds(
  config: NightlyConfig,
  seeds: NightlySeeds,
  digests: CodeDigests,
  previous: PreviousDeployment | null,
): NightlyPlan {
  const app = config.deploymentType === 'oxide-app';
  // A feature binds bridge keys, and an oxide-bridge run gives its bridge a key only through bridge_key.
  requireValue(app || config.features.length === 0, 'an oxide-bridge nightly deployment takes no features');

  const factorySeed = parseBridgeFactorySeedDocument(seeds.bridgeFactory);
  const factoryInputs = {
    pcr0: digests.pcr0.toLowerCase(),
    code: digests.bridgeFactory,
    seed: JSON.parse(bridgeFactorySeedBytes(factorySeed).toString()),
  };
  const factoryDigest = canonicalSha256(factoryInputs);
  const bridgeFactoryId = hashedId('bfc', factoryInputs);
  const rollupVersion = factorySeed.deployment.rollupVersion;

  const rowKeys = app ? Object.keys(seeds.forwardingTable?.rows ?? {}).sort() : ['bridge'];
  requireValue(rowKeys.length > 0, 'the nightly deployment has no bridge');
  const bridgeDigests: Record<string, string> = {};
  const bridgeIds: Record<string, string> = {};
  for (const key of rowKeys) {
    const seed = app ? `brg-${key}` : 'brg';
    const document = seeds.bridges[key];
    requireValue(document, `the nightly deployment has no bridge seed ${seed}`);
    const { deployment } = document;
    requireValue(deployment.rollupVersion === rollupVersion, `bridge seed ${seed} is on another L2 than bfc`);
    const inputs = { bridgeFactory: factoryDigest, deployment, token: document.token, tokenClassId: digests.tokenClassId };
    bridgeDigests[key] = canonicalSha256(inputs);
    bridgeIds[key] = hashedId(seed, inputs);
  }
  const bridgeKeyById = Object.fromEntries(Object.entries(bridgeIds).map(([key, id]) => [id, key]));

  const fleetId = hashedId('flt', { bridgeFactory: factoryDigest });
  const channelId = hashedId('chn', {
    rollupVersion,
    code: digests.channel,
    broadcasterClassId: digests.broadcasterClassId,
  });

  const featureIds: Record<string, string> = {};
  const featureDigests: Record<string, string> = {};
  for (const key of config.features) {
    const seed = `fea-${key}`;
    const feature = seeds.features[key];
    requireValue(feature, `the nightly deployment has no feature seed ${seed}`);
    requireValue(feature.rollupVersion === rollupVersion, `feature seed ${seed} is on another L2 than bfc`);
    const bridges = Object.fromEntries(
      Object.entries(feature.bridges).map(([role, rowKey]) => {
        requireValue(bridgeDigests[rowKey], `feature seed ${seed} binds row ${rowKey}, which the nightly table lacks`);
        return [role, bridgeDigests[rowKey]];
      }),
    );
    const inputs = { project: feature.project, rollupVersion, bridges };
    featureDigests[key] = canonicalSha256(inputs);
    featureIds[key] = hashedId(seed, inputs);
  }

  let forwardingTableId: string | null = null;
  if (app) {
    const table = seeds.forwardingTable!;
    const rows = Object.fromEntries(
      rowKeys.map(key => [key, { bridge: bridgeDigests[key], intents: table.rows[key]!.intents }]),
    );
    const current = previous?.forwardingTable;
    const appendsToCurrent =
      current !== null &&
      current !== undefined &&
      current.codeMatches &&
      current.rollupVersion === rollupVersion &&
      Object.entries(current.rows).every(
        ([key, row]) =>
          bridgeIds[key] === row.bridge &&
          Object.entries(row.intents).every(([intent, fees]) =>
            sameIntents({ [intent]: fees }, { [intent]: table.rows[key]!.intents[intent as keyof RowIntents] }),
          ),
      );
    forwardingTableId = appendsToCurrent
      ? current.id
      : hashedId('ftb', { code: digests.forwardingTable, rollupVersion, rows });
  }

  let accountsId: string | null = null;
  let nameCoreId: string | null = null;
  let operatorId: string | null = null;
  if (app) {
    const names = seeds.names;
    requireValue(names, 'an app nightly deployment needs the name settings');
    const accountsInputs = {
      owner: names.owner.toLowerCase(),
      domainOwner: names.domainOwner.toLowerCase(),
      seed: names.accountsSeedSha256,
    };
    const accounts = canonicalSha256(accountsInputs);
    accountsId = hashedId('acc', accountsInputs);
    nameCoreId = hashedId('nc', { accounts, initialBeneficiary: names.owner.toLowerCase() });
    operatorId = hashedId('rop', { accounts, operator: names.operator.toLowerCase() });
  }

  const keepsDeployment =
    previous !== null &&
    previous.deploymentType === config.deploymentType &&
    previous.accounts === accountsId &&
    Object.entries(previous.bridges).every(([key, id]) => bridgeIds[key] === id && bridgeKeyById[id] === key) &&
    previous.features.every(id => Object.values(featureIds).includes(id));
  const deploymentId = keepsDeployment
    ? previous.id
    : hashedId('dep', {
        deploymentType: config.deploymentType,
        accounts: accountsId,
        bridges: bridgeDigests,
        features: featureDigests,
      });

  return {
    unitTag: nightlyUnitTag,
    deploymentType: config.deploymentType,
    channel: config.channel,
    bridgeFactoryId,
    bridgeIds,
    fleetId,
    channelId,
    forwardingTableId,
    accountsId,
    nameCoreId,
    operatorId,
    featureIds,
    deploymentId,
  };
}

// The digest of the code that an Etherplan project deploys: the creation code of every artifact that it names.
export function etherplanCodeDigest(project: string): string {
  const directory = path.join(root, 'etherplan', project);
  const artifacts = new Set<string>();
  for (const file of readdirSync(directory).filter(name => name.endsWith('.ethp'))) {
    for (const line of readFileSync(path.join(directory, file), 'utf8').split('\n')) {
      if (!/^\s*artifact\s*=/.test(line)) continue;
      for (const match of line.matchAll(/"([^"]+\.json)"/g)) artifacts.add(match[1]!);
    }
  }
  requireValue(artifacts.size > 0, `etherplan/${project} names no artifact`);
  return canonicalSha256(
    Object.fromEntries(
      [...artifacts].sort().map(artifact => {
        const file = path.resolve(directory, artifact);
        const compiled = record(parseJson(readFileSync(file), artifact), artifact);
        const bytecode = record(compiled.bytecode, `${artifact} bytecode`);
        return [artifact, stringField(bytecode.object, `${artifact} bytecode`, /^0x[0-9a-fA-F]+$/)];
      }),
    ),
  );
}

// Whether the code at `address` is the runtime code of a Forge artifact, with its immutables left out.
export function runsArtifactCode(liveCode: string, artifactFile: string): boolean {
  const compiled = record(parseJson(readFileSync(artifactFile), artifactFile), artifactFile);
  const deployed = record(compiled.deployedBytecode, `${artifactFile} deployedBytecode`);
  const expected = stringField(deployed.object, `${artifactFile} deployedBytecode`, /^0x[0-9a-fA-F]*$/).toLowerCase();
  const live = liveCode.toLowerCase().split('');
  if (live.length !== expected.length) return false;
  const references = record(deployed.immutableReferences ?? {}, `${artifactFile} immutableReferences`);
  for (const ranges of Object.values(references)) {
    for (const range of ranges as { start: number; length: number }[]) {
      for (let index = 2 + 2 * range.start; index < 2 + 2 * (range.start + range.length); index++) live[index] = '0';
    }
  }
  return live.join('') === expected;
}

async function l2ClassId(file: string, name: string): Promise<string> {
  const [{ loadContractArtifact }, { getContractClassFromArtifact }] = await Promise.all([
    import('@aztec-labs/aztec.js/abi'),
    import('@aztec-labs/stdlib/contract'),
  ]);
  const artifact = loadContractArtifact(parseJson(readFileSync(file), file) as never);
  requireValue(artifact.name === name, `Expected ${name} artifact in ${file}, found ${artifact.name}`);
  return (await getContractClassFromArtifact(artifact)).id.toString();
}

function readJson(file: string, what: string): unknown {
  return parseJson(readFileSync(file), what);
}

function readPrevious(
  bucket: string,
  environment: string,
  majorVersion: string,
  type: DeploymentType,
): PreviousDeployment | null {
  const site = deployEnvironment(environment);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-nightly-'));
  let manifest: unknown;
  try {
    const key = `${publicReleasePrefix(majorVersion, environment, type)}/current.json`;
    manifest = readPublic(bucket, key, site.region, path.join(temporary, 'current.json'))?.value;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  if (manifest === undefined) return null;
  const id = parseUnitId('entry', record(manifest, 'current deployment').deploymentId, 'current deployment ID');
  const store = s3Store(bucket, environment);
  const entry = readCurrent(store, entryUnit, id);
  requireValue(entry, `the current deployment ${id} has no record`);
  const { requires } = entry.record;
  const bridges = Object.fromEntries(
    Object.entries(requires)
      .filter(([role]) => role === 'bridge' || role.startsWith('bridge:'))
      .map(([role, upstream]) => [role === 'bridge' ? 'bridge' : role.slice('bridge:'.length), upstream.id]),
  );
  const features = Object.keys(requires)
    .filter(role => role.startsWith('feature:'))
    .map(role => requires[role]!.id);
  let forwardingTable: PreviousForwardingTable | null = null;
  if (requires.forwardingTable) {
    const table = readRecord(store, forwardingTableUnit, requires.forwardingTable.ref);
    const liveCode = run('cast', ['code', table.table, '--rpc-url', l1Rpc()]).stdout.trim();
    forwardingTable = {
      id: table.id,
      rollupVersion: table.rollupVersion,
      rows: Object.fromEntries(
        Object.entries(table.rows).map(([key, row]) => [key, { bridge: row.bridge, intents: row.intents }]),
      ),
      codeMatches: runsArtifactCode(liveCode, path.join(root, forwardingTableArtifact)),
    };
  }
  return {
    id,
    deploymentType: entry.record.entry.deploymentType,
    accounts: requires.accounts?.id ?? null,
    bridges,
    features,
    forwardingTable,
  };
}

const forwardingTableArtifact = 'dist/l1_stealth_deposit/artifacts/ForwardingTable.sol/ForwardingTable.json';

function pairs(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
}

// plan_nightly_ids ENVIRONMENT RELEASES_BUCKET MAJOR_VERSION OUTPUT_FILE: chooses the unit IDs of the environment's
// nightly deployment and writes them as the Deploy Oxide inputs. HOST_RELEASE_REFERENCE names the host release that
// the run deploys. The build outputs of every unit must exist.
export async function planNightlyIdsCommand(args: string[]): Promise<void> {
  const [environment, bucket, majorVersion, outputFile, ...extra] = args;
  requireValue(
    environment && bucket && majorVersion && outputFile && extra.length === 0,
    'usage: plan_nightly_ids ENVIRONMENT RELEASES_BUCKET MAJOR_VERSION OUTPUT_FILE',
  );
  stringField(environment, 'environment', environmentName);
  const profile = record(readJson(path.join(root, 'environments/profiles', `${environment}.json`), 'profile'), 'profile');
  requireValue(profile.nightly !== undefined, `the ${environment} profile has no nightly deployment`);
  requireValue(hashedUnitIds(environment), `the ${environment} profile must set hashedUnitIds for a nightly deployment`);
  const config = parseNightlyConfig(profile.nightly, `${environment} nightly`);
  const app = config.deploymentType === 'oxide-app';
  // The plan reads each seed by its name, which must not look like a hashed ID.
  const seed = (name: string) => {
    requireValue(seedName(environment, name) === name, `seed name ${name} ends like a hashed unit ID`);
    return name;
  };

  const forwardingTable = app
    ? parseForwardingTableSeedDocument(readJson(forwardingTableSeedFile(environment, seed('ftb')), 'forwarding-table seed'))
    : null;
  const rowKeys = app ? Object.keys(forwardingTable!.rows) : ['bridge'];
  for (const key of rowKeys) requireValue(key === 'bridge' || rowKeyPattern.test(key), `invalid row key ${key}`);
  const seeds: NightlySeeds = {
    bridgeFactory: readJson(bridgeFactorySeedFile(environment, seed('bfc')), 'bridge factory seed'),
    bridges: Object.fromEntries(
      rowKeys.map(key => [key, readSeedFile(environment, seed(app ? `brg-${key}` : 'brg'))]),
    ),
    forwardingTable,
    features: Object.fromEntries(
      config.features.map(key => [key, readFeatureSeedFile(environment, seed(`fea-${key}`))]),
    ),
    names: app
      ? {
          owner: nameOwner(environment),
          domainOwner: domainOwner(environment),
          operator: resolverOperator(environment),
          accountsSeedSha256: readAccountsSeed(environment, seed('acc'))?.sha256 ?? null,
        }
      : null,
  };
  const host = hostMeasurement(
    bucket,
    environment,
    parseJson(stringField(process.env.HOST_RELEASE_REFERENCE, 'HOST_RELEASE_REFERENCE'), 'HOST_RELEASE_REFERENCE'),
  );
  const digests: CodeDigests = {
    pcr0: host.pcr0,
    bridgeFactory: etherplanCodeDigest('bridge-factory'),
    tokenClassId: await l2ClassId(path.join(root, 'dist/l2_token/artifacts/OxideToken.json'), 'OxideToken'),
    channel: etherplanCodeDigest('channel'),
    broadcasterClassId: await l2ClassId(path.join(root, 'dist/l2_broadcaster/artifacts/Broadcaster.json'), 'Broadcaster'),
    forwardingTable: etherplanCodeDigest('forwarding-table'),
  };
  const previous = readPrevious(bucket, environment, majorVersion, config.deploymentType);
  const plan = planNightlyIds(config, seeds, digests, previous);

  const inputs = {
    unit_tag: plan.unitTag,
    deployment_type: plan.deploymentType,
    channel: plan.channel,
    bridge_factory_id: plan.bridgeFactoryId,
    bridge_id: app ? '' : plan.bridgeIds.bridge!,
    bridge_ids: app ? pairs(plan.bridgeIds) : '',
    forwarding_table_id: plan.forwardingTableId ?? '',
    fleet_id: plan.fleetId,
    deployment_id: plan.deploymentId,
    channel_id: plan.channel ? plan.channelId : '',
    features: pairs(plan.featureIds),
    accounts_id: plan.accountsId ?? '',
    name_core_id: plan.nameCoreId ?? '',
    operator_id: plan.operatorId ?? '',
  };
  writeFileSync(outputFile, `${JSON.stringify({ previous: previous?.id ?? null, plan, inputs }, null, 2)}\n`);
  console.log(JSON.stringify(inputs, null, 2));
}
