import { loadProject } from 'etherplan';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  type ComposeRequest,
  buildEntry,
  parseRequest,
  planEntry,
  publishEntry,
  resolveRecords,
} from '../composer/compose_deployment.js';
import { featureUnit, verifiedContracts } from '../feature/feature_record.js';
import {
  declaredVariables,
  featureModuleDirectory,
  migrationSubsidyConfigVariables,
  parseFeatureSeed,
  parseFeatureSeedFile,
  parseMigrationSubsidyConfig,
  pinVariable,
  readFeatureSeedFile,
  withFeatureBridges,
} from '../feature/feature_seed.js';
import { root } from '../lib/commands.js';
import { planRevision, readCurrent, requireAnchor } from '../lib/unit_record.js';
import type { UnitResult } from '../lib/unit_result.js';
import { fleetUnit } from '../tee/fleet_record.js';
import {
  addBridge,
  addChannel,
  addFeature,
  dependsOn,
  featureCandidate,
  featureSeed,
  hex,
  hostRelease,
  l2,
  memoryStore,
  testBridgeFactory,
} from './fixtures.js';

type Json = Record<string, unknown>;

test('a feature seed names its project, its L2, the bridges it binds and its other variables', () => {
  const seed = parseFeatureSeed(featureSeed({ sUsds: 'brg-susds-v1', dai: 'brg-dai-v1' }));
  assert.deepEqual(Object.keys(seed.bridges), ['dai', 'sUsds']);
  assert.equal(seed.variables.skyDaiAddress, hex('d', 40));
  const base = featureSeed({ sUsds: 'brg-susds-v1' });
  for (const [change, message] of [
    [{ extra: 1 }, /must contain project, rollupVersion, bridges, and variables/],
    [{ project: 'Sky' }, /feature project/],
    [{ rollupVersion: 'v1' }, /feature rollup version/],
    [{ bridges: { 'S-usds': 'brg-susds-v1' } }, /invalid feature bridge role/],
    [{ bridges: { sUsds: 'BRG' } }, /feature bridge sUsds/],
    [{ bridges: { a: 'brg-v1', b: 'brg-v1' } }, /binds a bridge under two roles/],
    [{ variables: { owner: hex('1', 40) } }, /feature variable owner is set by the deployer/],
    [{ variables: { sUsdsPortal: hex('1', 40) } }, /feature variable sUsdsPortal is set by the deployer/],
    [{ variables: { skyDaiAddress: 'PENDING_DAI' } }, /is not reviewed/],
    [{ variables: { skyDaiAddress: { a: 1 } } }, /must be a string, a safe integer, or a boolean/],
  ] as [Json, RegExp][]) {
    assert.throws(() => parseFeatureSeed({ ...base, ...change }), message);
  }
  // A seed that does not bind the DAI bridge sets the DAI Portal of another environment itself.
  const external = parseFeatureSeed(featureSeed({ sUsds: 'brg-susds-v1' }, { daiPortal: hex('1', 40) }));
  assert.equal(external.variables.daiPortal, hex('1', 40));
});

test('pin variables follow the contract ID and the getter of each created contract', () => {
  assert.equal(pinVariable('skyWithdrawalExecutor'), 'skyWithdrawalExecutorCodeHash');
  assert.equal(pinVariable('skyWithdrawalExecutor', 'SUBSIDY'), 'skyWithdrawalExecutorSubsidyCodeHash');
  assert.equal(pinVariable('skyEscrowFactory', 'IMPLEMENTATION'), 'skyEscrowFactoryImplementationCodeHash');
  assert.equal(pinVariable('accountFactory', 'implementation'), 'accountFactoryImplementationCodeHash');
  assert.equal(pinVariable('factory', 'ESCROW_IMPLEMENTATION'), 'factoryEscrowImplementationCodeHash');
});

test('the Sky module declares the pin variables of its pinned contracts', () => {
  const declared = declaredVariables(featureModuleDirectory('sky'));
  for (const name of [
    'skyWithdrawalExecutorCodeHash',
    'skyWithdrawalExecutorSubsidyCodeHash',
    'skyEscrowFactoryCodeHash',
    'skyEscrowFactoryImplementationCodeHash',
    'sUsdsPortal',
    'daiPortal',
  ])
    assert.ok(declared.has(name), name);
});

test('the swap module declares the pin variables of its pinned contract and the DAI bridge role', () => {
  const declared = declaredVariables(featureModuleDirectory('swap'));
  for (const name of ['swapEscrowFactoryCodeHash', 'swapEscrowFactoryImplementationCodeHash', 'daiUnderlying'])
    assert.ok(declared.has(name), name);
});

test('the bridge-on-withdraw modules declare the pin variables of their pinned contract and the DAI bridge role', () => {
  for (const [project, factory] of [
    ['cctp', 'cctpBridgeEscrowFactory'],
    ['across', 'acrossBridgeEscrowFactory'],
  ] as const) {
    const declared = declaredVariables(featureModuleDirectory(project));
    for (const name of [`${factory}CodeHash`, `${factory}ImplementationCodeHash`, 'daiUnderlying'])
      assert.ok(declared.has(name), `${project}: ${name}`);
  }
});

test('the multistep module deploys the Sky converter adapter wherever its seed supplies the converter', async () => {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'oxide-multistep-module-')));
  const file = path.join(directory, 'main.ethp');
  const externals = ['uniswapUniversalRouter', 'weth', 'acrossSpokePool', 'cctpTokenMessenger', 'usdc'];
  const base = {
    mixer: 'oxide/test/fea-multistep',
    ...Object.fromEntries(
      externals.flatMap((name, i) => [
        [`${name}Address`, hex(String(i + 1), 40)],
        [`${name}CodeHash`, hex(String(i + 1), 64)],
      ]),
    ),
  };
  const ids = async (chainId: number, sky: boolean) => {
    const inputs = { ...base, ...(sky ? { skyDaiUsdsAddress: hex('6', 40), skyDaiUsdsCodeHash: hex('6', 64) } : {}) };
    writeFileSync(
      file,
      `chain_id = ${chainId}\nmodule "multistep" {\n  source = ${JSON.stringify(path.relative(directory, featureModuleDirectory('multistep')))}\n` +
        Object.entries(inputs)
          .map(([name, value]) => `  ${name} = ${JSON.stringify(value)}`)
          .join('\n') +
        '\n}\n',
    );
    const { spec } = await loadProject(file, { env: {} });
    return spec.modules!.instances[0]!.resources;
  };
  try {
    for (const chainId of [1, 11155111, 31337]) {
      const without = await ids(chainId, false);
      assert.ok(!without.contract?.skyConverterAdapter);
      assert.ok(!without.external?.skyDaiUsds);
      const supplied = await ids(chainId, true);
      assert.ok(supplied.contract?.skyConverterAdapter);
      assert.ok(supplied.external?.skyDaiUsds);
      assert.equal(Object.keys(supplied.contract!).length, Object.keys(without.contract!).length + 1);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('prepare requires each migration subsidy setting to be a uint128 decimal string', () => {
  const values = {
    targetRelayerProfit: '100000000000000000',
    maxSubsidyPerOperation: (2n ** 128n - 1n).toString(),
    minMigratedAmount: '0',
  };
  assert.deepEqual(parseMigrationSubsidyConfig(values), values);
  for (const [value, message] of [
    [undefined, /the migration feature seed sets no minMigratedAmount/],
    [1000, /minMigratedAmount must be a decimal string that fits uint128/],
    ['01', /minMigratedAmount must be a decimal string that fits uint128/],
    [(2n ** 128n).toString(), /minMigratedAmount must be a decimal string that fits uint128/],
  ] as [string | number | undefined, RegExp][]) {
    const changed: Record<string, string | number | boolean> = { ...values };
    if (value === undefined) delete changed.minMigratedAmount;
    else changed.minMigratedAmount = value;
    assert.throws(() => parseMigrationSubsidyConfig(changed), message);
  }
});

test('every checked-in feature seed parses and sets only variables its module or root consumes', () => {
  const seeds = path.join(root, 'environments/deployments/seeds');
  for (const environment of readdirSync(seeds)) {
    const directory = path.join(seeds, environment, 'features');
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory)) {
      const value = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
      // An example seed is a template with values to fill in, so only its variable names are checked.
      const seed = file.endsWith('example.json') ? value : parseFeatureSeedFile(value);
      const project = featureModuleDirectory(seed.project);
      const declared = new Set([
        ...declaredVariables(project),
        'operationExecutorCodeHash',
        ...(seed.project === 'migration' ? migrationSubsidyConfigVariables : []),
      ]);
      for (const name of Object.keys(seed.variables)) assert.ok(declared.has(name), `${file}: ${name}`);
    }
  }
});

test('a feature seed file binds bridge keys, and the run gives the bridge of each key', () => {
  const file = readFeatureSeedFile('v6-prod', 'fea-sky-v6');
  assert.deepEqual(file.bridges, { dai: 'dai', sUsds: 'susds' });
  const keys = { dai: 'brg-dai-v6', susds: 'brg-susds-v6' };
  assert.deepEqual(withFeatureBridges(file, keys).bridges, { dai: 'brg-dai-v6', sUsds: 'brg-susds-v6' });
  assert.deepEqual(withFeatureBridges(file, keys).variables, file.variables);
  assert.throws(() => withFeatureBridges(file, { dai: 'brg-dai-v6' }), /binds bridge key susds as sUsds/);
  // A key that names an Object property is an ordinary key.
  const inherited = { ...file, bridges: { dai: 'constructor' } };
  assert.deepEqual(withFeatureBridges(inherited, { constructor: 'brg-dai-v6' }).bridges, { dai: 'brg-dai-v6' });
  assert.throws(
    () => withFeatureBridges(inherited, {}),
    /binds bridge key constructor as dai, and the run gives no bridge/,
  );
});

test('a feature ID stays on its project, its L2 and the bridges it binds', () => {
  const store = memoryStore();
  const susds = addBridge(store, 'brg-susds-v1');
  const bridges = { sUsds: { id: 'brg-susds-v1', ref: susds.ref } };
  addFeature(store, 'fea-sky-v1', bridges);
  const current = readCurrent(store, featureUnit, 'fea-sky-v1')!;
  // New contracts publish a new revision of the same ID.
  const redeployed = featureCandidate(store, 'fea-sky-v1', bridges, {
    contracts: {
      skyWithdrawalExecutor: {
        address: hex('7', 40),
        codeHash: hex('7', 64),
        deployment: {
          blockNumber: '2',
          transactionHash: hex('7', 64),
          blockHash: hex('9', 64),
          codeHash: hex('7', 64),
        },
        created: [],
      },
    },
  });
  assert.ok(planRevision(store, featureUnit, 'fea-sky-v1', redeployed as never).value);
  // Another L2 or another bridge needs a new feature ID.
  const moved = featureCandidate(store, 'fea-sky-v1', bridges, { rollup: hex('8', 40) });
  assert.throws(() => requireAnchor(featureUnit, current, moved as never, (moved as Json).requires as never), /rollup/);
  const other = addBridge(store, 'brg-susds-v2');
  const rebound = featureCandidate(store, 'fea-sky-v1', { sUsds: { id: 'brg-susds-v2', ref: other.ref } });
  assert.throws(() => planRevision(store, featureUnit, 'fea-sky-v1', rebound as never), /fixed for fea-sky-v1/);
  // A record binds exactly the bridges its seed names.
  assert.throws(
    () => store.addRecord(featureUnit, 'fea-sky-v2', featureCandidate(store, 'fea-sky-v2', bridges, { requires: {} })),
    /exactly the bridges its seed binds/,
  );
});

test('feature receipts accept environment workspaces and preserve legacy evidence without a new revision', () => {
  const store = memoryStore();
  const bridge = addBridge(store, 'brg-susds-v1');
  const bridges = { sUsds: { id: 'brg-susds-v1', ref: bridge.ref } };
  const legacy = addFeature(store, 'fea-sky-v1', bridges);
  const candidate = featureCandidate(store, 'fea-sky-v1', bridges, { workspace: 'dev' });
  assert.equal(planRevision(store, featureUnit, 'fea-sky-v1', candidate as never).value, undefined);
  assert.equal(readCurrent(store, featureUnit, 'fea-sky-v1')!.ref.sha256, legacy.sha256);
  const ownerCalls = { setConfig: { address: hex('7', 40), transactions: [hex('8', 64)] } };
  store.addRecord(
    featureUnit,
    'fea-sky-v2',
    featureCandidate(store, 'fea-sky-v2', bridges, { workspace: 'dev', ownerCalls }),
  );
  assert.equal(readCurrent(store, featureUnit, 'fea-sky-v2')!.record.workspace, 'dev');
  assert.deepEqual(readCurrent(store, featureUnit, 'fea-sky-v2')!.record.ownerCalls, ownerCalls);
  for (const workspace of ['devnext', 'dev__fea-other']) {
    assert.throws(
      () => store.addRecord(featureUnit, 'fea-sky-v3', featureCandidate(store, 'fea-sky-v3', bridges, { workspace })),
      /workspace differs from feature identity/,
    );
  }
});

test('a feature record takes each contract of the root result with its creation proof', () => {
  const proof = {
    address: hex('5', 40),
    blockNumber: '3',
    transactionHash: hex('1', 64),
    blockHash: hex('2', 64),
    codeHash: hex('3', 64),
    createdCode: [{ getter: 'SUBSIDY', address: hex('6', 40), codeHash: hex('4', 64) }],
  };
  const unit = (executor: object) =>
    ({
      external: { skyDai: { address: hex('8', 40), transactions: [] } },
      contract: { skyWithdrawalExecutor: { transactions: [], ...executor } },
      call: {},
    }) as unknown as UnitResult;
  const contracts = verifiedContracts(unit({ address: hex('5', 40), creationProof: proof }));
  assert.equal(contracts.skyWithdrawalExecutor!.codeHash, hex('3', 64));
  assert.deepEqual(contracts.skyWithdrawalExecutor!.created, [
    { getter: 'SUBSIDY', address: hex('6', 40), codeHash: hex('4', 64) },
  ]);
  assert.throws(() => verifiedContracts(unit({ address: hex('5', 40) })), /creation proof/);
  assert.throws(
    () => verifiedContracts(unit({ address: hex('7', 40), creationProof: proof })),
    /differs from its recorded address/,
  );
});

// A bridge deployment of `bridge` with a fleet, in an in-memory catalog.
function bridgeDeployment() {
  const store = memoryStore();
  const susds = addBridge(store, 'brg-susds-v1');
  const factoryRef = testBridgeFactory(store);
  const hostRef = store.add('deployments/host/enc-007-abc', hostRelease('enc-007-abc'));
  const image = (name: string) => `537528034684.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${'1'.repeat(64)}`;
  const fleetRef = store.addRecord(fleetUnit, 'flt-v1', {
    stage: 'ready',
    requires: { bridgeFactory: dependsOn(store, 'identity', factoryRef) },
    host: hostRef,
    services: {
      registrar: store.add('deployments/service/registrar', { service: 'registrar', image: image('registrar') }),
      router: store.add('deployments/service/router', { service: 'router', image: image('router') }),
    },
    amiId: 'ami-1234abcd',
    outputs: {
      platform: {},
      services: {
        router_url: 'https://flt-v1.example',
        registrar_image: image('registrar'),
        router_image: image('router'),
      },
      releases: { host_id: 'enc-007-abc' },
    },
    readiness: { ready: true },
  });
  const request: ComposeRequest = {
    deploymentId: 'dep-v1',
    deploymentType: 'oxide-bridge',
    bridges: [{ key: null, ref: susds.ref }],
    fleet: fleetRef,
  };
  return { store, susds, request };
}

const live = { warnings: [] };
const meta = { gitSha: 'a'.repeat(40), deployedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };

test('a deployment publishes each feature with the bridges it binds and the contracts it deployed', () => {
  const { store, susds, request } = bridgeDeployment();
  const without = buildEntry(resolveRecords(request, store), live, meta);
  assert.equal(without.features, undefined);
  const featureRef = addFeature(store, 'fea-sky-v1', { sUsds: { id: 'brg-susds-v1', ref: susds.ref } });
  const withFeature = { ...request, features: { 'fea-sky-v1': featureRef } };
  const records = resolveRecords(withFeature, store);
  const entry = buildEntry(records, live, meta);
  const executor = readCurrent(store, featureUnit, 'fea-sky-v1')!.record.contracts.skyWithdrawalExecutor!;
  assert.deepEqual(entry.features, {
    'fea-sky-v1': {
      project: 'sky',
      bridges: { sUsds: 'brg-susds-v1' },
      contracts: { skyWithdrawalExecutor: hex('5', 40), skyWithdrawalExecutorSubsidy: executor.created[0]!.address },
      variables: { skyDaiAddress: hex('d', 40), skyDaiCodeHash: hex('d', 64) },
    },
  });
  const plan = planEntry(store, records, entry);
  assert.equal(plan.candidate.requires['feature:fea-sky-v1']!.pin, 'exact');
  publishEntry(store, plan);
  // A feature cannot leave a deployment once listed.
  assert.throws(
    () => planEntry(store, resolveRecords(request, store), without),
    /fea-sky-v1 is a feature of dep-v1; a deployment cannot drop a feature/,
  );
});

test("a feature's OperationExecutor code hash is the code hash of the deployment's channel", () => {
  const { store, susds, request } = bridgeDeployment();
  const channel = addChannel(store, 'chn-v1');
  const migration = (id: string, codeHash: string) =>
    addFeature(
      store,
      id,
      { destination: { id: 'brg-susds-v1', ref: susds.ref } },
      {
        project: 'migration',
        seed: {
          project: 'migration',
          rollupVersion: l2.rollupVersion,
          bridges: { destination: 'brg-susds-v1' },
          variables: { sourcePortal: hex('a', 40), payoutToken: hex('d', 40), operationExecutorCodeHash: codeHash },
        },
        contracts: {
          migrationExecutor: {
            address: hex('5', 40),
            codeHash: hex('5', 64),
            deployment: {
              blockNumber: '2',
              transactionHash: hex('7', 64),
              blockHash: hex('9', 64),
              codeHash: hex('5', 64),
            },
            created: [{ getter: 'SUBSIDY', address: hex('6', 40), codeHash: hex('6', 64) }],
          },
        },
      },
    );
  // The channel fixture's executor runs the code hex('b', 64).
  const good = migration('fea-mig-dai-v1', hex('b', 64));
  const entry = buildEntry(
    resolveRecords({ ...request, channel, features: { 'fea-mig-dai-v1': good } }, store),
    live,
    meta,
  );
  const fields = entry.features!['fea-mig-dai-v1']!;
  assert.equal(fields.variables.sourcePortal, hex('a', 40));
  assert.equal(fields.variables.payoutToken, hex('d', 40));
  assert.equal(fields.contracts.migrationExecutor, hex('5', 40));
  assert.equal(fields.contracts.migrationExecutorSubsidy, hex('6', 40));
  const bad = migration('fea-mig-dai-v2', hex('e', 64));
  assert.throws(
    () => resolveRecords({ ...request, channel, features: { 'fea-mig-dai-v2': bad } }, store),
    /fea-mig-dai-v2 names another OperationExecutor code hash than the channel's 0xb+; set operationExecutorCodeHash in the feature seed to it and deploy the feature again/,
  );
  // A deployment without a channel has no executor to compare.
  resolveRecords({ ...request, channel: undefined, features: { 'fea-mig-dai-v2': bad } }, store);
});

test('a feature binds only bridges of the deployment, on their L2, at its current revision', () => {
  const { store, request } = bridgeDeployment();
  const other = addBridge(store, 'brg-other-v1');
  const stray = addFeature(store, 'fea-sky-v1', { sUsds: { id: 'brg-other-v1', ref: other.ref } });
  assert.throws(
    () => resolveRecords({ ...request, features: { 'fea-sky-v1': stray } }, store),
    /binds brg-other-v1 as sUsds, which is not a bridge of this deployment/,
  );
  const elsewhere = addFeature(
    store,
    'fea-sky-v2',
    {},
    { rollupVersion: '7', seed: { ...featureSeed({}), rollupVersion: '7' } },
  );
  assert.throws(
    () => resolveRecords({ ...request, features: { 'fea-sky-v2': elsewhere } }, store),
    /feature fea-sky-v2 is on another L2/,
  );
  const first = addFeature(store, 'fea-sky-v3', {});
  addFeature(store, 'fea-sky-v3', {}, { sourceCommit: 'b'.repeat(40), contracts: {} });
  assert.throws(
    () => resolveRecords({ ...request, features: { 'fea-sky-v3': first } }, store),
    /fea-sky-v3 reference is not its current revision/,
  );
});

test('the request takes features by ID', () => {
  const ref = (component: string, id: string) => ({
    path: `oxide-poc/dev/deployments/${component}/${id}/${'a'.repeat(64)}.json`,
    sha256: 'a'.repeat(64),
  });
  const refs = { bridge: ref('bridge', 'brg-v7'), fleet: ref('fleet', 'flt-v7') };
  const feature = ref('feature', 'fea-sky-v7');
  const parsed = parseRequest('dep-v7', 'oxide-bridge', { ...refs, features: { 'fea-sky-v7': feature } }, 'dev');
  assert.deepEqual(parsed.features, { 'fea-sky-v7': feature });
  assert.equal(parseRequest('dep-v7', 'oxide-bridge', refs, 'dev').features, undefined);
  assert.throws(
    () => parseRequest('dep-v7', 'oxide-bridge', { ...refs, features: { 'fea-other': feature } }, 'dev'),
    /feature reference fea-other is a revision of fea-sky-v7/,
  );
  assert.throws(
    () =>
      parseRequest(
        'dep-v7',
        'oxide-bridge',
        { ...refs, features: { 'fea-sky-v7': ref('bridge', 'fea-sky-v7') } },
        'dev',
      ),
    /wrong component|not a feature revision/,
  );
});
