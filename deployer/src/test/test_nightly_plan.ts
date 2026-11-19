import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parseSeedFile, readSeedDocument, readSeedFile } from '../bridge/parse_bridge_seed.js';
import { bridgeFactorySeedFile } from '../bridge_factory/parse_bridge_factory_seed.js';
import { parseFeatureSeedFile, readFeatureSeedFile } from '../feature/feature_seed.js';
import {
  forwardingTableSeedFile,
  forwardingTableUnit,
  parseForwardingTableSeedDocument,
} from '../forwarding_table/forwarding_table.js';
import { root } from '../lib/commands.js';
import { sharedSeeds } from '../lib/environment.js';
import { seedName } from '../lib/seed_name.js';
import { dependency, readRecord, unitDirectory } from '../lib/unit_record.js';
import { parseNameCoreSeedDocument, readNameCoreSeed } from '../names/name_core.js';
import { rowTypeFees, sweepFeeRows } from '../names/table_rows.js';
import {
  type CodeDigests,
  type Settings,
  type NightlyConfig,
  type NightlySeeds,
  type PreviousDeployment,
  parseNightlyConfig,
  planNightlyIds,
  previousForwardingTable,
  runsArtifactCode,
} from '../nightly/plan_nightly_ids.js';
import { memoryStore } from './fixtures.js';

const seedsDirectory = path.join(root, 'environments/deployments/seeds/v6-dev');
const read = (file: string) => JSON.parse(readFileSync(path.join(seedsDirectory, file), 'utf8'));

const config: NightlyConfig = parseNightlyConfig({ branch: 'main', features: ['sky'] }, 'nightly');

const settings: Settings = {
  portalOwner: `0x${'f'.repeat(40)}`,
  nameOwner: `0x${'a'.repeat(40)}`,
  domainOwner: `0x${'b'.repeat(40)}`,
  operator: `0x${'c'.repeat(40)}`,
  accountsSeedSha256: 'd'.repeat(64),
};

function seeds(): NightlySeeds {
  return {
    bridgeFactory: read('bridge-factories/bfc.json'),
    bridges: { dai: parseSeedFile(read('bridges/brg-dai.json')), susds: parseSeedFile(read('bridges/brg-susds.json')) },
    forwardingTable: parseForwardingTableSeedDocument(read('forwarding-tables/ftb.json')),
    nameCore: parseNameCoreSeedDocument(read('name-cores/nc.json')),
    features: { sky: parseFeatureSeedFile(read('features/fea-sky.json')) },
    settings: { ...settings },
  };
}

const digests: CodeDigests = {
  pcr0: 'a'.repeat(96),
  bridgeFactory: '1'.repeat(64),
  tokenClassId: `0x${'2'.repeat(64)}`,
  channel: '3'.repeat(64),
  broadcasterClassId: `0x${'4'.repeat(64)}`,
  forwardingTable: '5'.repeat(64),
};

// The deployment that a plan publishes, as the next run reads it back.
function published(plan: ReturnType<typeof planNightlyIds>, base: NightlySeeds): PreviousDeployment {
  return {
    id: plan.deploymentId,
    accounts: plan.accountsId,
    bridges: plan.bridgeIds,
    features: Object.values(plan.featureIds),
    forwardingTable: {
      id: plan.forwardingTableId,
      owner: settings.nameOwner,
      rollupVersion: '679261766',
      beneficiaryRow: base.forwardingTable.beneficiaryRow,
      rows: Object.fromEntries(
        sweepFeeRows(base.nameCore.sweepFees).map(key => [
          key,
          { bridge: plan.bridgeIds[key]!, fees: rowTypeFees(base.nameCore.sweepFees, key) },
        ]),
      ),
      codeMatches: true,
    },
  };
}

test('with sharedSeeds, a unit ID is its seed name and a label, and reads the seed of its seed name', () => {
  assert.equal(sharedSeeds('v6-dev'), true);
  assert.equal(sharedSeeds('v6-prod'), false);
  assert.equal(seedName('v6-dev', 'bfc-0a1b2c3d'), 'bfc');
  assert.equal(seedName('v6-dev', 'brg-dai-0a1b2c3d'), 'brg-dai');
  assert.equal(seedName('v6-dev', 'bfc-test'), 'bfc');
  assert.throws(() => seedName('v6-dev', 'bfc'), /has no label/);
  // Without sharedSeeds, every ID reads the seed of its own ID.
  assert.equal(seedName('v6-prod', 'brg-dai-v6'), 'brg-dai-v6');

  const bridge = readSeedDocument('v6-dev', 'brg-dai-00000002', 'bfc-00000001');
  assert.equal(bridge.deployment.bridgeFactory, 'bfc-00000001');
  assert.deepEqual(readSeedFile('v6-dev', 'brg-dai-test'), parseSeedFile(read('bridges/brg-dai.json')));
  assert.deepEqual(readFeatureSeedFile('v6-dev', 'fea-sky-00000003').bridges, { dai: 'dai', sUsds: 'susds' });
  assert.equal(bridgeFactorySeedFile('v6-dev', 'bfc-00000001'), path.join(seedsDirectory, 'bridge-factories/bfc.json'));
  assert.equal(forwardingTableSeedFile('v6-dev', 'ftb-00000004'), path.join(seedsDirectory, 'forwarding-tables/ftb.json'));
  assert.deepEqual(readNameCoreSeed('v6-dev', 'nc-00000005'), readNameCoreSeed('v6-dev', 'nc-test'));
});

test('a nightly configuration names the branch and lists the features of the app', () => {
  assert.deepEqual(parseNightlyConfig({ branch: 'next' }, 'n'), { branch: 'next', features: [] });
  assert.deepEqual(parseNightlyConfig({ branch: 'main', features: ['sky', 'cctp'] }, 'n'), {
    branch: 'main',
    features: ['cctp', 'sky'],
  });
  for (const [value, message] of [
    [{ features: [] }, /invalid n.branch/],
    [{ branch: '-x' }, /invalid n.branch/],
    [{ branch: 'main', features: ['sky', 'sky'] }, /twice/],
    [{ branch: 'main', features: ['Sky'] }, /list of feature keys/],
    [{ branch: 'main', deploymentType: 'oxide-app' }, /unknown fields: deploymentType/],
  ] as const) {
    assert.throws(() => parseNightlyConfig(value, 'n'), message);
  }
});

test('the same build and seeds plan the same IDs, and every unit ID is its seed name and a digest', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  assert.deepEqual(planNightlyIds(config, seeds(), digests, null), first);
  const ids = [
    first.bridgeFactoryId,
    ...Object.values(first.bridgeIds),
    first.fleetId,
    first.channelId,
    first.forwardingTableId,
    first.accountsId,
    first.nameCoreId,
    first.operatorId,
    ...Object.values(first.featureIds),
    first.deploymentId,
  ];
  assert.deepEqual(
    ids.map(id => id.replace(/-[0-9a-f]{8}$/, '')),
    ['bfc', 'brg-dai', 'brg-susds', 'flt', 'chn', 'ftb', 'acc', 'nc', 'rop', 'fea-sky', 'dep'],
  );
  assert.ok(ids.every(id => /-[0-9a-f]{8}$/.test(id)));
  // The next run keeps the published deployment.
  const next = planNightlyIds(config, seeds(), digests, published(first, seeds()));
  assert.deepEqual(next, first);
});

test('a new PCR0 replaces the bridge factory and every unit fixed to it, but not the channel', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const next = planNightlyIds(config, seeds(), { ...digests, pcr0: 'b'.repeat(96) }, published(first, seeds()));
  for (const key of ['bridgeFactoryId', 'fleetId', 'forwardingTableId', 'deploymentId'] as const) {
    assert.notEqual(next[key], first[key], key);
  }
  assert.notEqual(next.bridgeIds.dai, first.bridgeIds.dai);
  assert.notEqual(next.featureIds.sky, first.featureIds.sky);
  assert.equal(next.channelId, first.channelId);
  assert.equal(next.nameCoreId, first.nameCoreId);
});

test('new token code replaces the bridges, and new executor code replaces only the channel', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const token = planNightlyIds(config, seeds(), { ...digests, tokenClassId: `0x${'9'.repeat(64)}` }, published(first, seeds()));
  assert.equal(token.bridgeFactoryId, first.bridgeFactoryId);
  assert.equal(token.fleetId, first.fleetId);
  assert.notEqual(token.bridgeIds.susds, first.bridgeIds.susds);
  assert.notEqual(token.deploymentId, first.deploymentId);

  const channel = planNightlyIds(config, seeds(), { ...digests, channel: '9'.repeat(64) }, published(first, seeds()));
  assert.notEqual(channel.channelId, first.channelId);
  assert.deepEqual({ ...channel, channelId: first.channelId }, first);
});

test('a new name owner replaces the accounts, the table and the units fixed to them, a new operator only it', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const owner = seeds();
  owner.settings = { ...settings, nameOwner: `0x${'e'.repeat(40)}` };
  const next = planNightlyIds(config, owner, digests, published(first, seeds()));
  // The name owner also owns the forwarding table.
  for (const key of ['accountsId', 'nameCoreId', 'operatorId', 'forwardingTableId', 'deploymentId'] as const) {
    assert.notEqual(next[key], first[key], key);
  }
  assert.equal(next.bridgeFactoryId, first.bridgeFactoryId);

  const adopted = seeds();
  adopted.settings = { ...settings, accountsSeedSha256: null };
  assert.notEqual(planNightlyIds(config, adopted, digests, null).accountsId, first.accountsId);

  const operator = seeds();
  operator.settings = { ...settings, operator: `0x${'e'.repeat(40)}` };
  const moved = planNightlyIds(config, operator, digests, published(first, seeds()));
  assert.notEqual(moved.operatorId, first.operatorId);
  assert.deepEqual({ ...moved, operatorId: first.operatorId }, first);
});

test('a policy or a feature variable change replaces no unit, and a new beneficiary row replaces only the table', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  const dai = changed.bridges.dai!;
  changed.bridges.dai = {
    ...dai,
    policies: { ...dai.policies, pricing: { ...dai.policies.pricing, subsidyPerProverClaim: '1' } },
  };
  const sky = changed.features.sky!;
  changed.features.sky = { ...sky, variables: { ...sky.variables, skyDaiAddress: `0x${'1'.repeat(40)}` } };
  assert.deepEqual(planNightlyIds(config, changed, digests, published(first, seeds())), first);
  // The rows keep their beneficiary fees for life, so the beneficiary row is fixed for the table.
  changed.forwardingTable = { ...changed.forwardingTable, beneficiaryRow: 'susds' };
  const moved = planNightlyIds(config, changed, digests, published(first, seeds()));
  assert.notEqual(moved.forwardingTableId, first.forwardingTableId);
  assert.deepEqual({ ...moved, forwardingTableId: first.forwardingTableId }, first);
});

test('a fixed bridge value replaces that bridge, its features, the table and the deployment', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  changed.bridges.susds = { ...changed.bridges.susds!, deployment: { ...changed.bridges.susds!.deployment, rate: '1' } };
  const next = planNightlyIds(config, changed, digests, published(first, seeds()));
  assert.equal(next.bridgeIds.dai, first.bridgeIds.dai);
  assert.notEqual(next.bridgeIds.susds, first.bridgeIds.susds);
  assert.notEqual(next.featureIds.sky, first.featureIds.sky);
  assert.notEqual(next.forwardingTableId, first.forwardingTableId);
  assert.notEqual(next.deploymentId, first.deploymentId);
  assert.equal(next.bridgeFactoryId, first.bridgeFactoryId);
});

test('the table and the deployment stay when a run only adds a SIPA type', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  changed.nameCore.sweepFees.registration!.susds = { sweepTip: '1', beneficiaryFee: '0' };
  const next = planNightlyIds(config, changed, digests, published(first, seeds()));
  assert.equal(next.forwardingTableId, first.forwardingTableId);
  assert.equal(next.deploymentId, first.deploymentId);
});

test('a new fee for a listed SIPA type or new table code replaces the table, not the deployment', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  changed.nameCore.sweepFees.deposit!.dai = { sweepTip: '1', beneficiaryFee: '0' };
  const fee = planNightlyIds(config, changed, digests, published(first, seeds()));
  assert.notEqual(fee.forwardingTableId, first.forwardingTableId);
  assert.equal(fee.deploymentId, first.deploymentId);

  const previous = published(first, seeds());
  const code = planNightlyIds(config, seeds(), { ...digests, forwardingTable: '9'.repeat(64) }, {
    ...previous,
    forwardingTable: { ...previous.forwardingTable, codeMatches: false },
  });
  assert.notEqual(code.forwardingTableId, first.forwardingTableId);
  assert.equal(code.deploymentId, first.deploymentId);
});

test('a live table that runs older code is replaced from its address alone, and the other units stay', () => {
  const store = memoryStore();
  const table = `0x${'7'.repeat(40)}`;
  // Records from before the beneficiary row and the name-core rows, which this build does not parse.
  const tableRef = store.add(unitDirectory('forwardingTable', 'ftb-old'), {
    kind: 'forwardingTable',
    id: 'ftb-old',
    environment: 'dev',
    stage: 'deployed',
    anchorSha256: 'e'.repeat(64),
    previous: null,
    requires: {},
    owner: settings.nameOwner,
    rollupVersion: '679261766',
    table,
    initialBeneficiary: table,
    beneficiary: table,
    rows: {},
    calls: {},
  });
  const nameCoreRef = store.add(unitDirectory('nameCore', 'nc-old'), { kind: 'nameCore', id: 'nc-old' });
  assert.throws(() => readRecord(store, forwardingTableUnit, tableRef), /invalid forwarding-table beneficiary row/);

  const read: string[] = [];
  const current = previousForwardingTable(
    store,
    dependency('identity', tableRef, { kind: 'forwardingTable', id: 'ftb-old', anchorSha256: 'e'.repeat(64) }),
    dependency('identity', nameCoreRef, { kind: 'nameCore', id: 'nc-old', anchorSha256: 'f'.repeat(64) }),
    address => {
      read.push(address);
      return false;
    },
  );
  assert.deepEqual(current, { id: 'ftb-old', codeMatches: false });
  assert.deepEqual(read, [table]);

  const first = planNightlyIds(config, seeds(), digests, null);
  const next = planNightlyIds(config, seeds(), digests, { ...published(first, seeds()), forwardingTable: current });
  assert.notEqual(next.forwardingTableId, current.id);
  assert.match(next.forwardingTableId, /^ftb-[0-9a-f]{8}$/);
  for (const key of ['accountsId', 'nameCoreId', 'operatorId', 'deploymentId'] as const) {
    assert.equal(next[key], first[key], key);
  }
});

test('a nightly feature binds only rows of the nightly name-core', () => {
  const changed = seeds();
  changed.features.sky = { ...changed.features.sky!, bridges: { dai: 'dai', usdc: 'usdc' } };
  assert.throws(() => planNightlyIds(config, changed, digests, null), /binds row usdc, which the nightly name-core lacks/);
});

test('a new Portal owner replaces the bridge factory and every unit fixed to it', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  changed.settings = { ...settings, portalOwner: `0x${'e'.repeat(40)}` };
  const next = planNightlyIds(config, changed, digests, published(first, seeds()));
  for (const key of ['bridgeFactoryId', 'fleetId', 'forwardingTableId', 'deploymentId'] as const) {
    assert.notEqual(next[key], first[key], key);
  }
  assert.notEqual(next.bridgeIds.dai, first.bridgeIds.dai);
  assert.equal(next.accountsId, first.accountsId);
});

test('a revert after growth gets a new ID, not the ID that grew', () => {
  // The table grows from one SIPA type to two, then the second type goes again.
  const base = seeds();
  delete base.nameCore.sweepFees.registration;
  const first = planNightlyIds(config, base, digests, null);
  const grown = planNightlyIds(config, seeds(), digests, published(first, base));
  assert.equal(grown.forwardingTableId, first.forwardingTableId);
  const reverted = planNightlyIds(config, base, digests, published(grown, seeds()));
  assert.notEqual(reverted.forwardingTableId, first.forwardingTableId);
  // The deployment grows a feature, then drops it again.
  const plain = planNightlyIds({ ...config, features: [] }, seeds(), digests, null);
  const featured = planNightlyIds(config, seeds(), digests, published(plain, seeds()));
  assert.equal(featured.deploymentId, plain.deploymentId);
  const dropped = planNightlyIds({ ...config, features: [] }, seeds(), digests, published(featured, seeds()));
  assert.notEqual(dropped.deploymentId, plain.deploymentId);
  // A rerun of the same night plans the same IDs.
  assert.deepEqual(planNightlyIds(config, base, digests, published(grown, seeds())), reverted);
});

test('a live contract runs an artifact when its code matches outside the immutables', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-artifact-'));
  try {
    const file = path.join(directory, 'artifact.json');
    writeFileSync(
      file,
      JSON.stringify({ deployedBytecode: { object: '0x6000000000ff', immutableReferences: { 7: [{ start: 1, length: 4 }] } } }),
    );
    assert.equal(runsArtifactCode('0x60deadbeefff', file), true);
    assert.equal(runsArtifactCode('0x61deadbeefff', file), false);
    assert.equal(runsArtifactCode('0x60deadbeef', file), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('every nightly profile sets sharedSeeds and names seeds that exist', () => {
  const profiles = path.join(root, 'environments/profiles');
  for (const file of readdirSync(profiles).filter(name => name.endsWith('.json'))) {
    const profile = JSON.parse(readFileSync(path.join(profiles, file), 'utf8'));
    if (profile.nightly === undefined) continue;
    const environment = path.basename(file, '.json');
    assert.equal(sharedSeeds(environment), true, `${environment} sharedSeeds`);
    const nightly = parseNightlyConfig(profile.nightly, `${environment} nightly`);
    const directory = path.join(root, 'environments/deployments/seeds', environment);
    const json = (name: string) => JSON.parse(readFileSync(path.join(directory, name), 'utf8'));
    const nameCore = parseNameCoreSeedDocument(json('name-cores/nc.json'));
    const plan = planNightlyIds(
      nightly,
      {
        bridgeFactory: json('bridge-factories/bfc.json'),
        bridges: Object.fromEntries(
          sweepFeeRows(nameCore.sweepFees).map(key => [key, parseSeedFile(json(`bridges/brg-${key}.json`))]),
        ),
        forwardingTable: parseForwardingTableSeedDocument(json('forwarding-tables/ftb.json')),
        nameCore,
        features: Object.fromEntries(
          nightly.features.map(key => [key, parseFeatureSeedFile(json(`features/fea-${key}.json`))]),
        ),
        settings,
      },
      digests,
      null,
    );
    assert.ok(readNameCoreSeed(environment, plan.nameCoreId), `${environment} name-core seed`);
  }
});
