import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { readSeedDocument, readSeedFile } from '../bridge/parse_bridge_seed.js';
import { bridgeFactorySeedFile } from '../bridge_factory/parse_bridge_factory_seed.js';
import { readFeatureSeedFile } from '../feature/feature_seed.js';
import { parseForwardingTableSeedDocument } from '../forwarding_table/forwarding_table.js';
import { root } from '../lib/commands.js';
import { seedAliases, seedName } from '../lib/seed_aliases.js';
import {
  type CodeDigests,
  type NightlyConfig,
  type NightlySeeds,
  type PreviousDeployment,
  parseNightlyConfig,
  planNightlyIds,
  runsArtifactCode,
} from '../nightly/plan_nightly_ids.js';

const seedsDirectory = path.join(root, 'environments/deployments/seeds/v6-dev');
const read = (file: string) => JSON.parse(readFileSync(path.join(seedsDirectory, file), 'utf8'));

function withAliases<T>(value: string, body: () => T): T {
  const before = process.env.OXIDE_SEED_ALIASES;
  process.env.OXIDE_SEED_ALIASES = value;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env.OXIDE_SEED_ALIASES;
    else process.env.OXIDE_SEED_ALIASES = before;
  }
}

const config: NightlyConfig = parseNightlyConfig(
  { deploymentType: 'oxide-app', seedTag: 'mig-v6-1', features: ['sky'] },
  'nightly',
);

function seeds(): NightlySeeds {
  return {
    bridgeFactory: read('bridge-factories/bfc-mig-v6-1.json'),
    bridges: {
      dai: readSeedFile('v6-dev', 'brg-dai-mig-v6-1'),
      susds: readSeedFile('v6-dev', 'brg-susds-mig-v6-1'),
    },
    forwardingTable: parseForwardingTableSeedDocument(read('forwarding-tables/ftb-mig-v6-1.json')),
    features: { sky: readFeatureSeedFile('v6-dev', 'fea-sky-mig-v6-1') },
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
    deploymentType: plan.deploymentType,
    accounts: plan.accountsId,
    bridges: plan.bridgeIds,
    features: Object.values(plan.featureIds),
    forwardingTable: {
      id: plan.forwardingTableId!,
      rollupVersion: '679261766',
      rows: Object.fromEntries(
        Object.entries(base.forwardingTable!.rows).map(([key, row]) => [
          key,
          { bridge: plan.bridgeIds[key]!, intents: row.intents },
        ]),
      ),
      codeMatches: true,
    },
  };
}

test('seed aliases map a unit to its seed', () => {
  withAliases('bfc-dev-0a1b2c3d=bfc-dev, brg-dai-dev-01234567=brg-dai-dev', () => {
    assert.equal(seedName('bfc-dev-0a1b2c3d'), 'bfc-dev');
    assert.equal(seedName('brg-dai-dev-01234567'), 'brg-dai-dev');
    assert.equal(seedName('bfc-other'), 'bfc-other');
  });
  assert.equal(seedName('bfc-dev-0a1b2c3d'), 'bfc-dev-0a1b2c3d');
  assert.equal(seedAliases('').size, 0);
  for (const [value, message] of [
    ['bfc-a', /is not ID=seed/],
    ['bfc-a=bfc-a', /names its own seed/],
    ['bfc-a=bfc-b,bfc-a=bfc-c', /name bfc-a twice/],
    ['Bfc=bfc-b', /invalid unit ID/],
  ] as const) {
    assert.throws(() => seedAliases(value), message);
  }
});

test('a run reads aliased seeds under their seed names', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-seed-aliases-'));
  const before = process.env.OXIDE_SEEDS_DIR;
  process.env.OXIDE_SEEDS_DIR = directory;
  try {
    for (const kind of ['bridges', 'features', 'bridge-factories']) mkdirSync(path.join(directory, 'v6-dev', kind), { recursive: true });
    for (const file of ['bridges/brg-dai-mig-v6-1.json', 'features/fea-sky-mig-v6-1.json']) {
      writeFileSync(path.join(directory, 'v6-dev', file), JSON.stringify(read(file)));
    }
    const aliases = [
      'bfc-mig-v6-1-00000001=bfc-mig-v6-1',
      'brg-dai-mig-v6-1-00000002=brg-dai-mig-v6-1',
      'fea-sky-mig-v6-1-00000003=fea-sky-mig-v6-1',
    ].join(',');
    withAliases(aliases, () => {
      // The run gives the bridge factory, so the alias changes only the seed file the bridge reads.
      const bridge = readSeedDocument('v6-dev', 'brg-dai-mig-v6-1-00000002', 'bfc-mig-v6-1-00000001');
      assert.equal(bridge.deployment.bridgeFactory, 'bfc-mig-v6-1-00000001');
      const feature = readFeatureSeedFile('v6-dev', 'fea-sky-mig-v6-1-00000003');
      assert.deepEqual(feature.bridges, { dai: 'dai', sUsds: 'susds' });
      assert.equal(
        bridgeFactorySeedFile('v6-dev', 'bfc-mig-v6-1-00000001'),
        path.join(directory, 'v6-dev/bridge-factories/bfc-mig-v6-1.json'),
      );
    });
    // Without aliases, every unit reads the seed of its own ID.
    const own = readSeedFile('v6-dev', 'brg-dai-mig-v6-1');
    assert.equal(own.deployment.rollupVersion, read('bridges/brg-dai-mig-v6-1.json').deployment.rollupVersion);
    assert.throws(() => readSeedFile('v6-dev', 'brg-dai-mig-v6-1-00000002'), /ENOENT/);
  } finally {
    if (before === undefined) delete process.env.OXIDE_SEEDS_DIR;
    else process.env.OXIDE_SEEDS_DIR = before;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a nightly configuration names the deployment type, the seed tag and the features', () => {
  assert.deepEqual(parseNightlyConfig({ deploymentType: 'oxide-bridge', seedTag: 'dev' }, 'n'), {
    deploymentType: 'oxide-bridge',
    seedTag: 'dev',
    channel: false,
    features: [],
  });
  assert.equal(config.channel, true);
  for (const [value, message] of [
    [{ deploymentType: 'other', seedTag: 'dev' }, /deploymentType/],
    [{ deploymentType: 'oxide-app', seedTag: 'a-very-long-seed-tag' }, /at most 15/],
    [{ deploymentType: 'oxide-app', seedTag: 'dev', channel: true }, /channel is for oxide-bridge/],
    [{ deploymentType: 'oxide-app', seedTag: 'dev', features: ['sky', 'sky'] }, /twice/],
    [{ deploymentType: 'oxide-app', seedTag: 'dev', extra: 1 }, /unknown fields: extra/],
  ] as const) {
    assert.throws(() => parseNightlyConfig(value, 'n'), message);
  }
});

test('the same build and seeds plan the same IDs, and the aliases name every rotating unit', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  assert.deepEqual(planNightlyIds(config, seeds(), digests, null), first);
  assert.match(first.bridgeFactoryId, /^bfc-mig-v6-1-[0-9a-f]{8}$/);
  assert.match(first.bridgeIds.dai!, /^brg-dai-mig-v6-1-[0-9a-f]{8}$/);
  assert.equal(first.accountsId, 'acc-mig-v6-1');
  assert.equal(first.nameCoreId, 'nc-mig-v6-1');
  assert.equal(first.operatorId, 'rop-mig-v6-1');
  assert.deepEqual(Object.keys(first.seedAliases).sort(), [
    'bfc-mig-v6-1',
    'brg-dai-mig-v6-1',
    'brg-susds-mig-v6-1',
    'chn-mig-v6-1',
    'fea-sky-mig-v6-1',
    'flt-mig-v6-1',
    'ftb-mig-v6-1',
  ]);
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
  assert.deepEqual({ ...channel, channelId: first.channelId, seedAliases: {} }, { ...first, seedAliases: {} });
});

test('a policy, a feature variable or a beneficiary change replaces no unit', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  const dai = changed.bridges.dai!;
  changed.bridges.dai = {
    ...dai,
    policies: { ...dai.policies, pricing: { ...dai.policies.pricing, subsidyPerProverClaim: '1' } },
  };
  const sky = changed.features.sky!;
  changed.features.sky = { ...sky, variables: { ...sky.variables, skyDaiAddress: `0x${'1'.repeat(40)}` } };
  changed.forwardingTable = { ...changed.forwardingTable!, beneficiary: `0x${'2'.repeat(40)}` };
  assert.deepEqual(planNightlyIds(config, changed, digests, published(first, seeds())), first);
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

test('the table and the deployment stay when a run only adds an intent', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  changed.forwardingTable!.rows.susds!.intents.registration = { sweepTip: '1', beneficiaryFee: '0' };
  const next = planNightlyIds(config, changed, digests, published(first, seeds()));
  assert.equal(next.forwardingTableId, first.forwardingTableId);
  assert.equal(next.deploymentId, first.deploymentId);
  assert.equal(next.seedAliases['ftb-mig-v6-1'], first.forwardingTableId);
});

test('a new fee for a listed intent or new table code replaces the table, not the deployment', () => {
  const first = planNightlyIds(config, seeds(), digests, null);
  const changed = seeds();
  changed.forwardingTable!.rows.dai!.intents.deposit = { sweepTip: '1', beneficiaryFee: '0' };
  const fee = planNightlyIds(config, changed, digests, published(first, seeds()));
  assert.notEqual(fee.forwardingTableId, first.forwardingTableId);
  assert.equal(fee.deploymentId, first.deploymentId);

  const previous = published(first, seeds());
  const code = planNightlyIds(config, seeds(), { ...digests, forwardingTable: '9'.repeat(64) }, {
    ...previous,
    forwardingTable: { ...previous.forwardingTable!, codeMatches: false },
  });
  assert.notEqual(code.forwardingTableId, first.forwardingTableId);
  assert.equal(code.deploymentId, first.deploymentId);
});

test('a nightly feature binds only rows of the nightly forwarding table', () => {
  const changed = seeds();
  changed.features.sky = { ...changed.features.sky!, bridges: { dai: 'dai', usdc: 'usdc' } };
  assert.throws(() => planNightlyIds(config, changed, digests, null), /binds row usdc, which the nightly table lacks/);
  assert.throws(
    () => planNightlyIds({ ...config, deploymentType: 'oxide-bridge' }, seeds(), digests, null),
    /oxide-bridge nightly deployment takes no features/,
  );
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

test('every nightly profile names seeds that exist', () => {
  const profiles = path.join(root, 'environments/profiles');
  for (const file of readdirSync(profiles).filter(name => name.endsWith('.json'))) {
    const profile = JSON.parse(readFileSync(path.join(profiles, file), 'utf8'));
    if (profile.nightly === undefined) continue;
    const environment = path.basename(file, '.json');
    const nightly = parseNightlyConfig(profile.nightly, `${environment} nightly`);
    const tag = nightly.seedTag;
    const directory = path.join(root, 'environments/deployments/seeds', environment);
    const json = (name: string) => JSON.parse(readFileSync(path.join(directory, name), 'utf8'));
    const table =
      nightly.deploymentType === 'oxide-app'
        ? parseForwardingTableSeedDocument(json(`forwarding-tables/ftb-${tag}.json`))
        : null;
    const rows = table ? Object.keys(table.rows) : ['bridge'];
    const plan = planNightlyIds(
      nightly,
      {
        bridgeFactory: json(`bridge-factories/bfc-${tag}.json`),
        bridges: Object.fromEntries(
          rows.map(key => [key, readSeedFile(environment, table ? `brg-${key}-${tag}` : `brg-${tag}`)]),
        ),
        forwardingTable: table,
        features: Object.fromEntries(
          nightly.features.map(key => [key, readFeatureSeedFile(environment, `fea-${key}-${tag}`)]),
        ),
      },
      digests,
      null,
    );
    if (table) {
      assert.ok(existsSync(path.join(directory, `name-cores/${plan.nameCoreId}.json`)), `${environment} name-core seed`);
    }
  }
});
