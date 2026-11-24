import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { type BridgeSeedFile, parseSeedFile, seedsDirectory } from '../bridge/parse_bridge_seed.js';
import { bridgeFactorySeedBytes, parseBridgeFactorySeedDocument } from '../bridge_factory/parse_bridge_factory_seed.js';
import { hostMeasurement } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { entryUnit } from '../composer/compose_deployment.js';
import { publicReleasePrefix, readPublic } from '../composer/publish_deployment_manifest.js';
import { type FeatureSeedFile, parseFeatureSeedFile } from '../feature/feature_seed.js';
import {
  type ForwardingTableSeed,
  forwardingTableUnit,
  parseForwardingTableSeedDocument,
  rowKeyPattern,
} from '../forwarding_table/forwarding_table.js';
import { address, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment, environmentName, sharedSeeds } from '../lib/environment.js';
import { l1Rpc } from '../lib/l2.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { maxUnitIdLength, parseUnitId, unitIdPattern } from '../lib/unit_id.js';
import {
  type Dependency,
  type Store,
  canonicalSha256,
  parseRevisionRef,
  readCurrent,
  readRecord,
  s3Store,
} from '../lib/unit_record.js';
import { domainOwner, nameOwner, resolverOperator } from '../names/common.js';
import { type NameCoreSeed, nameCoreTableRows, nameCoreUnit, parseNameCoreSeedDocument } from '../names/name_core.js';
import { type TableRow, type TypeFees, rowTypeFees, sweepFeeRows } from '../names/table_rows.js';

// The nightly deployment of an environment is an app, from the `nightly` object of its profile: the branch that the
// schedule deploys it from and the features it lists. The environment sets sharedSeeds (seed_name.ts), and its seeds
// have names without a label: bfc, brg-<row> for each row of nc, ftb, fea-<key>, nc, and acc when the accounts adopt
// existing contracts.
export type NightlyConfig = {
  // The branch that the schedule deploys the app from.
  branch: string;
  features: string[];
};

// The environment settings that units are fixed to, and the accounts seed when the accounts adopt existing contracts.
export type Settings = {
  // The owner of the bridge factory.
  portalOwner: string;
  // The owner of the accounts and the forwarding table, and the initial beneficiary of the name-core.
  nameOwner: string;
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

// The app that the environment serves now, and its forwarding table.
export type PreviousDeployment = {
  id: string;
  accounts: string;
  // Bridge ID by row key.
  bridges: Record<string, string>;
  features: string[];
  forwardingTable: PreviousForwardingTable;
};

// A table that does not run the code of this build gets a new ID, so only its ID counts.
export type PreviousForwardingTable =
  | { id: string; codeMatches: false }
  | {
      id: string;
      owner: string;
      rollupVersion: string;
      beneficiaryRow: string;
      // The rows that the current name-core wrote on the table, with the fees of each SIPA type. A row whose factories
      // of one type charge different fees has none.
      rows: Record<string, { bridge: string; fees: TypeFees | undefined }>;
      // Whether the live table runs the code of this build.
      codeMatches: true;
    };

export type NightlySeeds = {
  bridgeFactory: unknown;
  // By row key.
  bridges: Record<string, BridgeSeedFile>;
  forwardingTable: ForwardingTableSeed;
  // Its sweep fees list the rows of the app, and the fees that name-core writes on the table.
  nameCore: NameCoreSeed;
  features: Record<string, FeatureSeedFile>;
  settings: Settings;
};

export type NightlyPlan = {
  bridgeFactoryId: string;
  // Bridge ID by row key.
  bridgeIds: Record<string, string>;
  fleetId: string;
  channelId: string;
  forwardingTableId: string;
  accountsId: string;
  nameCoreId: string;
  operatorId: string;
  featureIds: Record<string, string>;
  deploymentId: string;
};

const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function parseNightlyConfig(value: unknown, what: string): NightlyConfig {
  const config = record(value, what);
  const unknown = Object.keys(config).filter(key => key !== 'branch' && key !== 'features');
  requireValue(unknown.length === 0, `${what} has unknown fields: ${unknown.join(', ')}`);
  const branch = stringField(config.branch, `${what}.branch`, branchPattern);
  const features = config.features ?? [];
  requireValue(
    Array.isArray(features) && features.every(key => typeof key === 'string' && rowKeyPattern.test(key)),
    `${what}.features must be a list of feature keys`,
  );
  requireValue(new Set(features).size === features.length, `${what}.features lists a key twice`);
  return { branch, features: [...(features as string[])].sort() };
}

// The ID of a unit that is replaced only when one of its fixed inputs changes: its seed name and a digest of them.
function hashedId(seed: string, inputs: unknown): string {
  const id = `${seed}-${canonicalSha256(inputs).slice(0, 8)}`;
  requireValue(unitIdPattern.test(id) && id.length <= maxUnitIdLength, `${id} is not a valid unit ID`);
  return id;
}

function sameFees(a: TypeFees, b: TypeFees | undefined): boolean {
  return canonicalSha256(a) === canonicalSha256(b ?? null);
}

// Chooses the unit IDs of one nightly run. A unit keeps its ID while the values that are fixed for the life of the ID
// stay the same, and gets a new ID when one of them changes:
// - The bridge factory, from the PCR0, the code of the contracts it deploys, its seed and its owner.
// - Each bridge, from its bridge factory, the deployment and token sections of its seed, and the token class ID.
// - The fleet, from its bridge factory.
// - The channel, from its L2 and the code of its executor and broadcaster.
// - Each feature, from its project, its L2 and its bridges.
// - The forwarding table, from its code, its owner, its L2, its beneficiary row, and the bridge and the name-core fees
//   of each row. The current table stays while the run only adds rows or SIPA types to it, as the table is
//   append-only.
// - The accounts, from their owner, their domain owner and the contracts that their seed adopts.
// - The name-core, from its accounts and its initial beneficiary, the name owner.
// - The resolver operator, from its accounts and the operator address.
// - The deployment, from its accounts, bridges and features. The current deployment stays while the run only adds
//   bridges or features to it.
// A table or deployment that grew keeps its first digest, so the digest of a replacement also covers the ID that it
// replaces: a change that removes a row or a feature again gets a new ID, not the ID that grew.
export function planNightlyIds(
  config: NightlyConfig,
  seeds: NightlySeeds,
  digests: CodeDigests,
  previous: PreviousDeployment | null,
): NightlyPlan {
  const { settings } = seeds;
  const factorySeed = parseBridgeFactorySeedDocument(seeds.bridgeFactory);
  const factoryInputs = {
    pcr0: digests.pcr0.toLowerCase(),
    code: digests.bridgeFactory,
    seed: JSON.parse(bridgeFactorySeedBytes(factorySeed).toString()),
    owner: settings.portalOwner.toLowerCase(),
  };
  const factoryDigest = canonicalSha256(factoryInputs);
  const bridgeFactoryId = hashedId('bfc', factoryInputs);
  const rollupVersion = factorySeed.deployment.rollupVersion;

  const table = seeds.forwardingTable;
  const sweepFees = seeds.nameCore.sweepFees;
  const rowKeys = sweepFeeRows(sweepFees);
  requireValue(rowKeys.length > 0, 'the nightly name-core has no row');
  const bridgeDigests: Record<string, string> = {};
  const bridgeIds: Record<string, string> = {};
  for (const key of rowKeys) {
    const seed = `brg-${key}`;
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
        requireValue(bridgeDigests[rowKey], `feature seed ${seed} binds row ${rowKey}, which the nightly name-core lacks`);
        return [role, bridgeDigests[rowKey]];
      }),
    );
    const inputs = { project: feature.project, rollupVersion, bridges };
    featureDigests[key] = canonicalSha256(inputs);
    featureIds[key] = hashedId(seed, inputs);
  }

  const rows = Object.fromEntries(
    rowKeys.map(key => [key, { bridge: bridgeDigests[key], factories: rowTypeFees(sweepFees, key) }]),
  );
  const owner = settings.nameOwner.toLowerCase();
  const current = previous?.forwardingTable;
  const appendsToCurrent =
    current !== undefined &&
    current.codeMatches &&
    current.owner.toLowerCase() === owner &&
    current.rollupVersion === rollupVersion &&
    current.beneficiaryRow === table.beneficiaryRow &&
    Object.entries(current.rows).every(
      ([key, row]) =>
        bridgeIds[key] === row.bridge &&
        row.fees !== undefined &&
        Object.entries(row.fees).every(([type, fees]) =>
          sameFees({ [type]: fees }, { [type]: rowTypeFees(sweepFees, key)[type as keyof TypeFees] }),
        ),
    );
  const forwardingTableId = appendsToCurrent
    ? current.id
    : hashedId('ftb', {
        code: digests.forwardingTable,
        owner,
        rollupVersion,
        beneficiaryRow: table.beneficiaryRow,
        rows,
        replaces: current?.id ?? null,
      });

  const accountsInputs = {
    owner,
    domainOwner: settings.domainOwner.toLowerCase(),
    seed: settings.accountsSeedSha256,
  };
  const accounts = canonicalSha256(accountsInputs);
  const accountsId = hashedId('acc', accountsInputs);

  const keepsDeployment =
    previous !== null &&
    previous.accounts === accountsId &&
    Object.entries(previous.bridges).every(([key, id]) => bridgeIds[key] === id && bridgeKeyById[id] === key) &&
    previous.features.every(id => Object.values(featureIds).includes(id));
  const deploymentId = keepsDeployment
    ? previous.id
    : hashedId('dep', {
        accounts: accountsId,
        bridges: bridgeDigests,
        features: featureDigests,
        replaces: previous?.id ?? null,
      });

  return {
    bridgeFactoryId,
    bridgeIds,
    fleetId,
    channelId,
    forwardingTableId,
    accountsId,
    nameCoreId: hashedId('nc', { accounts, initialBeneficiary: owner }),
    operatorId: hashedId('rop', { accounts, operator: settings.operator.toLowerCase() }),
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

function readPrevious(bucket: string, environment: string, majorVersion: string): PreviousDeployment | null {
  const site = deployEnvironment(environment);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-nightly-'));
  let manifest: unknown;
  try {
    const key = `${publicReleasePrefix(majorVersion, environment, 'oxide-app')}/current.json`;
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
  requireValue(
    requires.accounts && requires.nameCore && requires.forwardingTable,
    `the current deployment ${id} is not an app`,
  );
  const bridges = Object.fromEntries(
    Object.entries(requires)
      .filter(([role]) => role.startsWith('bridge:'))
      .map(([role, upstream]) => [role.slice('bridge:'.length), upstream.id]),
  );
  const features = Object.keys(requires)
    .filter(role => role.startsWith('feature:'))
    .map(role => requires[role]!.id);
  const runsBuildCode = (table: string) => {
    const liveCode = run('cast', ['code', table, '--rpc-url', l1Rpc()]).stdout.trim();
    return runsArtifactCode(liveCode, path.join(root, forwardingTableArtifact));
  };
  return {
    id,
    accounts: requires.accounts.id,
    bridges,
    features,
    forwardingTable: previousForwardingTable(store, requires.forwardingTable, requires.nameCore, runsBuildCode),
  };
}

// The forwarding table of the current app, and the rows that its name-core wrote on it. `runsBuildCode` tells if the
// table at an address runs the code of this build. If it does not, the run reads only the table address: the table
// gets a new ID, and the records of a table from an older build can have fields that this build does not parse.
export function previousForwardingTable(
  store: Store,
  forwardingTable: Dependency,
  nameCore: Dependency,
  runsBuildCode: (table: string) => boolean,
): PreviousForwardingTable {
  const { ref, id } = parseRevisionRef(forwardingTable.ref, store.environment, 'forwardingTable');
  const table = stringField(record(store.fetch(ref), 'forwarding-table record').table, 'forwarding table', address);
  if (!runsBuildCode(table)) return { id, codeMatches: false };
  const receipt = readRecord(store, forwardingTableUnit, forwardingTable.ref);
  const rows = nameCoreTableRows(readRecord(store, nameCoreUnit, nameCore.ref));
  return {
    id: receipt.id,
    owner: receipt.owner,
    rollupVersion: receipt.rollupVersion,
    beneficiaryRow: receipt.beneficiaryRow,
    rows: Object.fromEntries(
      Object.entries(rows).map(([key, row]) => [key, { bridge: row.bridge, fees: listedTypeFees(row) }]),
    ),
    codeMatches: true,
  };
}

// The fees of each SIPA type in a row, when every factory of a type charges the same.
function listedTypeFees(row: TableRow): TypeFees | undefined {
  const fees: TypeFees = {};
  for (const { sipaType, sweepTip, beneficiaryFee } of Object.values(row.factories)) {
    const known = fees[sipaType];
    if (known && (known.sweepTip !== sweepTip || known.beneficiaryFee !== beneficiaryFee)) return undefined;
    fees[sipaType] = { sweepTip, beneficiaryFee };
  }
  return fees;
}

const forwardingTableArtifact = 'dist/l1_stealth_deposit/artifacts/ForwardingTable.sol/ForwardingTable.json';

function pairs(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
}

// plan_nightly_ids ENVIRONMENT RELEASES_BUCKET MAJOR_VERSION OUTPUT_FILE: chooses the unit IDs of the environment's
// nightly app and writes them as the Deploy Oxide inputs. HOST_RELEASE_REFERENCE names the host release whose PCR0 the
// run deploys, and PORTAL_OWNER is the owner of a new bridge factory. The build outputs of every unit must exist.
export async function planNightlyIdsCommand(args: string[]): Promise<void> {
  const [environment, bucket, majorVersion, outputFile, ...extra] = args;
  requireValue(
    environment && bucket && majorVersion && outputFile && extra.length === 0,
    'usage: plan_nightly_ids ENVIRONMENT RELEASES_BUCKET MAJOR_VERSION OUTPUT_FILE',
  );
  stringField(environment, 'environment', environmentName);
  const profile = record(readJson(path.join(root, 'environments/profiles', `${environment}.json`), 'profile'), 'profile');
  requireValue(profile.nightly !== undefined, `the ${environment} profile has no nightly deployment`);
  requireValue(sharedSeeds(environment), `the ${environment} profile must set sharedSeeds for a nightly deployment`);
  const config = parseNightlyConfig(profile.nightly, `${environment} nightly`);
  // The plan reads each seed file by its seed name.
  const seed = (kind: string, name: string) => path.join(seedsDirectory(), environment, kind, `${name}.json`);

  const forwardingTable = parseForwardingTableSeedDocument(readJson(seed('forwarding-tables', 'ftb'), 'table seed'));
  const nameCore = parseNameCoreSeedDocument(readJson(seed('name-cores', 'nc'), 'name-core seed'));
  const seeds: NightlySeeds = {
    bridgeFactory: readJson(seed('bridge-factories', 'bfc'), 'bridge factory seed'),
    bridges: Object.fromEntries(
      sweepFeeRows(nameCore.sweepFees).map(key => [key, parseSeedFile(readJson(seed('bridges', `brg-${key}`), 'bridge seed'))]),
    ),
    forwardingTable,
    nameCore,
    features: Object.fromEntries(
      config.features.map(key => [key, parseFeatureSeedFile(readJson(seed('features', `fea-${key}`), 'feature seed'))]),
    ),
    settings: {
      portalOwner: stringField(process.env.PORTAL_OWNER, 'PORTAL_OWNER', address),
      nameOwner: nameOwner(environment),
      domainOwner: domainOwner(environment),
      operator: resolverOperator(environment),
      // The accounts adopt existing contracts only when they have a seed.
      accountsSeedSha256: existsSync(seed('accounts', 'acc')) ? sha256(readFileSync(seed('accounts', 'acc'))) : null,
    },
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
  const previous = readPrevious(bucket, environment, majorVersion);
  const plan = planNightlyIds(config, seeds, digests, previous);

  // The nightly workflow sets the deployment type, the channel and the unit tag; these are the unit IDs.
  const inputs = {
    bridge_factory_id: plan.bridgeFactoryId,
    bridge_ids: pairs(plan.bridgeIds),
    forwarding_table_id: plan.forwardingTableId,
    fleet_id: plan.fleetId,
    deployment_id: plan.deploymentId,
    channel_id: plan.channelId,
    accounts_id: plan.accountsId,
    name_core_id: plan.nameCoreId,
    operator_id: plan.operatorId,
    features: pairs(plan.featureIds),
  };
  writeFileSync(outputFile, `${JSON.stringify({ previous: previous?.id ?? null, plan, inputs }, null, 2)}\n`);
  console.log(JSON.stringify(inputs, null, 2));
}
