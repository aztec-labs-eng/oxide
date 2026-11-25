import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  computeWithdrawalExecutorPins,
  fpcFunderAddress,
  resolveWithdrawalExecutorInputs,
} from '../bridge/withdrawal_executor_pins.js';
import {
  type ComposeRequest,
  buildEntry,
  parseRequest,
  planEntry,
  publishEntry,
  resolveRecords,
} from '../composer/compose_deployment.js';
import { SpecResolver, compileSpec } from '../feature/etherplan_spec.js';
import { type FeaturePins, computeFeaturePins, requireFeaturePlanMatchesPins } from '../feature/feature_pins.js';
import { featureBridgeRole, featureUnit, requireFeatureAnchor, verifiedContracts } from '../feature/feature_record.js';
import {
  declaredVariables,
  featureProjectDirectory,
  migrationSubsidyConfigVariables,
  parseBridgeKeys,
  parseFeatureSeed,
  parseFeatureSeedFile,
  parseMigrationSubsidyConfig,
  pinVariable,
  readFeatureSeedFile,
  withFeatureBridges,
} from '../feature/feature_seed.js';
import { runFeatureSeed } from '../feature/prepare_feature_inputs.js';
import { root, run } from '../lib/commands.js';
import { dependency, planRevision, readCurrent, requireAnchor } from '../lib/unit_record.js';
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
  onChain,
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

test('the Sky project declares the pin variables of its pinned contracts', () => {
  const declared = declaredVariables(featureProjectDirectory('sky'));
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

test('the swap project declares the pin variables of its pinned contract and the DAI bridge role', () => {
  const declared = declaredVariables(featureProjectDirectory('swap'));
  for (const name of [
    'swapEscrowFactoryCodeHash',
    'swapEscrowFactoryImplementationCodeHash',
    'daiPortal',
    'daiPortalCodeHash',
    'daiUnderlying',
  ])
    assert.ok(declared.has(name), name);
});

test('the bridge-on-withdraw projects declare the pin variables of their pinned contract and the DAI bridge role', () => {
  for (const [project, factory] of [
    ['cctp', 'cctpBridgeEscrowFactory'],
    ['across', 'acrossBridgeEscrowFactory'],
  ] as const) {
    const declared = declaredVariables(featureProjectDirectory(project));
    for (const name of [
      `${factory}CodeHash`,
      `${factory}ImplementationCodeHash`,
      'daiPortal',
      'daiPortalCodeHash',
      'daiUnderlying',
    ])
      assert.ok(declared.has(name), `${project}: ${name}`);
  }
});

test('the multistep project deploys the Sky converter adapter wherever its seed supplies the converter', () => {
  const externals = ['uniswapUniversalRouter', 'weth', 'acrossSpokePool', 'cctpTokenMessenger', 'usdc'];
  const base = [
    '--var',
    'mixer=oxide/test/fea-multistep',
    ...externals.flatMap((name, i) => [
      '--var',
      `${name}Address=${hex(String(i + 1), 40)}`,
      '--var',
      `${name}CodeHash=${hex(String(i + 1), 64)}`,
    ]),
  ];
  const sky = ['--var', `skyDaiUsdsAddress=${hex('6', 40)}`, '--var', `skyDaiUsdsCodeHash=${hex('6', 64)}`];
  const ids = (chainId: number, vars: string[]) =>
    compileSpec(featureProjectDirectory('multistep'), 'test', [...base, ...vars, '--var', `chainId=${chainId}`]);
  for (const chainId of [1, 11155111, 31337]) {
    const without = ids(chainId, []);
    assert.ok(!without.contracts.some(contract => contract.id === 'skyConverterAdapter'));
    assert.ok(!('skyDaiUsds' in without.externals));
    const supplied = ids(chainId, sky);
    assert.ok(supplied.contracts.some(contract => contract.id === 'skyConverterAdapter'));
    assert.ok('skyDaiUsds' in supplied.externals);
    assert.equal(supplied.contracts.length, without.contracts.length + 1);
  }
});

test('a feature seed that binds no bridge runs without FEATURE_BRIDGES', () => {
  const seed = runFeatureSeed(memoryStore(), 'v6-prod', 'fea-multistep-v6', '');
  assert.deepEqual(seed.bridges, {});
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

test('every checked-in feature seed parses and sets only variables its project declares', () => {
  const seeds = path.join(root, 'environments/deployments/seeds');
  for (const environment of readdirSync(seeds)) {
    const directory = path.join(seeds, environment, 'features');
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory)) {
      const value = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
      // An example seed is a template with values to fill in, so only its variable names are checked.
      const seed = file.endsWith('example.json') ? value : parseFeatureSeedFile(value);
      const project = featureProjectDirectory(seed.project);
      const declared = new Set([
        ...declaredVariables(project),
        ...(seed.project === 'migration' ? migrationSubsidyConfigVariables : []),
      ]);
      for (const name of Object.keys(seed.variables)) assert.ok(declared.has(name), `${file}: ${name}`);
    }
  }
});

test('a feature seed file binds bridge keys, and the run gives the bridge of each key', () => {
  const file = readFeatureSeedFile('v6-prod', 'fea-sky-v6');
  assert.deepEqual(file.bridges, { dai: 'dai', sUsds: 'susds' });
  const keys = parseBridgeKeys('dai=brg-dai-v6,susds=brg-susds-v6');
  assert.deepEqual(withFeatureBridges(file, keys).bridges, { dai: 'brg-dai-v6', sUsds: 'brg-susds-v6' });
  assert.deepEqual(withFeatureBridges(file, keys).variables, file.variables);
  assert.throws(() => withFeatureBridges(file, { dai: 'brg-dai-v6' }), /binds bridge key susds as sUsds/);
  assert.throws(() => parseBridgeKeys('dai=brg-dai-v6,dai=brg-dai-v7'), /bridge key dai is named twice/);
  assert.throws(() => parseBridgeKeys('sUsds=brg-susds-v6'), /invalid bridge key pair/);
  assert.throws(() => parseBridgeKeys('dai'), /invalid bridge key pair/);
  // A key that names an Object property is an ordinary key.
  assert.deepEqual(parseBridgeKeys('constructor=brg-dai-v6'), { constructor: 'brg-dai-v6' });
  const inherited = { ...file, bridges: { dai: 'constructor' } };
  assert.deepEqual(withFeatureBridges(inherited, { constructor: 'brg-dai-v6' }).bridges, { dai: 'brg-dai-v6' });
  assert.throws(
    () => withFeatureBridges(inherited, {}),
    /binds bridge key constructor as dai, and the run gives no bridge/,
  );
});

test('a feature run without bridges keeps the bridges of its current revision', () => {
  const store = memoryStore();
  assert.throws(() => runFeatureSeed(store, 'v6-prod', 'fea-sky-v6', ''), /has no revision; give FEATURE_BRIDGES/);
  const dai = addBridge(store, 'brg-dai-v6');
  const susds = addBridge(store, 'brg-susds-v6');
  addFeature(store, 'fea-sky-v6', {
    dai: { id: 'brg-dai-v6', ref: dai.ref },
    sUsds: { id: 'brg-susds-v6', ref: susds.ref },
  });
  const kept = runFeatureSeed(store, 'v6-prod', 'fea-sky-v6', '');
  assert.deepEqual(kept.bridges, { dai: 'brg-dai-v6', sUsds: 'brg-susds-v6' });
  const given = runFeatureSeed(store, 'v6-prod', 'fea-sky-v6', 'dai=brg-dai-v7,susds=brg-susds-v7');
  assert.deepEqual(given.bridges, { dai: 'brg-dai-v7', sUsds: 'brg-susds-v7' });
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

test('preparation refuses a change to a fixed feature value before anything deploys', () => {
  const store = memoryStore();
  const susds = addBridge(store, 'brg-susds-v1');
  const other = addBridge(store, 'brg-susds-v2');
  addFeature(store, 'fea-sky-v1', { sUsds: { id: 'brg-susds-v1', ref: susds.ref } });
  const anchor = { project: 'sky', ...onChain };
  const binding = (ref: typeof susds.ref) => ({
    [featureBridgeRole('sUsds')]: dependency('identity', ref, store.read(ref.path) as never),
  });
  requireFeatureAnchor(store, 'fea-sky-v1', anchor, binding(susds.ref));
  assert.throws(
    () => requireFeatureAnchor(store, 'fea-sky-v1', anchor, binding(other.ref)),
    /bridge:sUsds is fixed for fea-sky-v1/,
  );
  assert.throws(
    () => requireFeatureAnchor(store, 'fea-sky-v1', { ...anchor, project: 'swap' }, binding(susds.ref)),
    /project is fixed for fea-sky-v1/,
  );
  // A feature ID without a revision has nothing to keep.
  requireFeatureAnchor(store, 'fea-sky-v2', anchor, binding(other.ref));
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

const pins: FeaturePins = {
  skyWithdrawalExecutor: {
    address: hex('5', 40),
    salt: hex('1', 64),
    initcodeHash: hex('2', 64),
    codeHash: hex('3', 64),
    created: [{ getter: 'SUBSIDY', createNonce: 1, address: hex('6', 40), codeHash: hex('4', 64) }],
  },
};
const pinned = {
  id: 'contract:skyWithdrawalExecutor',
  action: 'deploy',
  address: hex('5', 40),
  salt: hex('1', 64),
  initcodeHash: hex('2', 64),
  expectedCodeHash: hex('3', 64),
  creationProofMode: 'pinned-runtime',
  createdCode: [{ getter: 'SUBSIDY', createNonce: 1, address: hex('6', 40), codeHash: hex('4', 64) }],
};

test('a feature plan must deploy or reuse each pinned contract with its computed pins', () => {
  const plan = (resource: Json) => ({ resources: [{ id: 'external:skyDai' }, resource] });
  requireFeaturePlanMatchesPins(plan(pinned), pins);
  requireFeaturePlanMatchesPins(plan({ ...pinned, action: 'reuse', salt: undefined, initcodeHash: undefined }), pins);
  for (const changed of [
    { expectedCodeHash: hex('0', 64) },
    { initcodeHash: hex('7', 64) },
    { createdCode: [] },
    { createdCode: [{ ...pinned.createdCode[0], codeHash: hex('0', 64) }] },
    { creationProofMode: 'replay' },
  ])
    assert.throws(
      () => requireFeaturePlanMatchesPins(plan({ ...pinned, ...changed }), pins),
      /differs from the computed pins/,
    );
  assert.throws(() => requireFeaturePlanMatchesPins(plan({ ...pinned, address: hex('8', 40) }), pins), /elsewhere/);
  assert.throws(() => requireFeaturePlanMatchesPins({ resources: [] }, pins), /omits contract:skyWithdrawalExecutor/);
  assert.throws(
    () => requireFeaturePlanMatchesPins(plan({ ...pinned, id: 'contract:other' }), {}),
    /pins contract:other, which has no computed pins/,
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

const bridgeArtifacts = ['PlainWithdrawalExecutor', 'PlainWithdrawalSubsidy', 'FPCFunderTestnet'];
const skyArtifacts = ['SkyWithdrawalExecutor', 'SkyEscrowFactory', 'SkyEscrow', 'PlainWithdrawalSubsidy'];
const built = (names: string[]) =>
  names.every(name => existsSync(path.join(root, `dist/l1_contracts/artifacts/${name}.sol/${name}.json`)));
const anvilMissing = () => Boolean(spawnSync('anvil', ['--version']).error);

test('the spec resolver encodes and places a contract as the bridge pins do', t => {
  if (!built(bridgeArtifacts)) {
    t.skip('needs the bridge L1 build');
    return;
  }
  const directory = path.join(root, 'etherplan/bridge');
  const overlay = path.join(directory, 'main.local.ethpvars');
  const resolver = new SpecResolver(compileSpec(directory, 'local', ['--var-file', overlay]));
  const text = readFileSync(overlay, 'utf8');
  const value = (name: string) => new RegExp(`^${name} = "?([^"\\n]+)"?$`, 'm').exec(text)![1]!;
  const prepared = {
    mixer: value('mixer'),
    portal: value('portal'),
    owner: value('owner'),
    priceFeed: value('withdrawalPriceFeedAddress'),
    asset: value('underlyingAddress'),
    assetDecimals: 18,
    fee: value('plainWithdrawalExecutorFee'),
  };
  const funder = fpcFunderAddress(prepared, {
    chainId: Number(value('chainId')),
    registry: value('registryAddress'),
    rollupVersion: value('rollupVersion'),
    l2Beneficiary: value('fpcBeneficiary'),
  });
  const executor = computeWithdrawalExecutorPins(resolveWithdrawalExecutorInputs(prepared, funder));
  assert.equal(resolver.address('fpcFunder'), funder.toLowerCase());
  assert.equal(resolver.address('plainWithdrawalExecutor'), executor.executor.toLowerCase());
  assert.equal(resolver.initcodeHash('plainWithdrawalExecutor'), executor.initcodeHash);
  assert.deepEqual(resolver.dependencies('plainWithdrawalExecutor'), ['fpcFunder']);
  assert.ok(
    resolver.deploymentOrder().indexOf('fpcFunder') < resolver.deploymentOrder().indexOf('plainWithdrawalExecutor'),
  );
});

// Runtime code that returns `word` for every call: PUSH32 word, MSTORE at 0, RETURN 32 bytes.
const returns = (word: string | number) =>
  `0x7f${(typeof word === 'number' ? word.toString(16) : word.slice(2)).padStart(64, '0')}60005260206000f3`;

test('feature pins of the multistep project are empty, since no constructor creates a contract', async t => {
  const artifacts = [
    'MultiStepExecutor',
    'CurveAdapter',
    'MakerPsmAdapter',
    'ERC4626Adapter',
    'PortalDepositAdapter',
    'LifiIntentAdapter',
    'UserOpAdapter',
    'CheckAdapter',
    'UniswapV3Adapter',
    'WethAdapter',
    'AcrossAdapter',
    'CctpAdapter',
  ];
  if (!built(artifacts) || anvilMissing()) {
    t.skip('needs the multistep L1 build and Anvil');
    return;
  }
  const externals = ['uniswapUniversalRouter', 'weth', 'acrossSpokePool', 'cctpTokenMessenger', 'usdc'];
  const args = [
    '--var',
    'mixer=oxide/test/fea-multistep-pins',
    '--var',
    'chainId=31337',
    ...externals.flatMap((name, i) => [
      '--var',
      `${name}Address=${hex(String(i + 1), 40)}`,
      '--var',
      `${name}CodeHash=${hex(String(i + 1), 64)}`,
    ]),
  ];
  const spec = compileSpec(featureProjectDirectory('multistep'), 'test', args);
  assert.equal(spec.contracts.length, artifacts.length);
  assert.deepEqual(await computeFeaturePins(spec), {});
});

test('feature pins of the Sky project come from a local deployment of its contracts', async t => {
  if (!built(skyArtifacts) || anvilMissing()) {
    t.skip('needs the Sky L1 build and Anvil');
    return;
  }
  const a = (digit: string) => hex(digit, 40);
  const vars: Record<string, string | number> = {
    mixer: 'oxide/test/fea-sky-pins',
    chainId: 31337,
    owner: a('f'),
    rollupVersion: l2.rollupVersion,
    sUsdsPortal: a('1'),
    sUsdsPortalCodeHash: hex('1', 64),
    sUsdsUnderlying: a('2'),
    daiPortal: a('5'),
    daiPortalCodeHash: hex('5', 64),
    skyDaiAddress: a('6'),
    skyDaiCodeHash: hex('6', 64),
    skyUsdsAddress: a('7'),
    skyUsdsCodeHash: hex('7', 64),
    skySUsdsCodeHash: hex('2', 64),
    skyDaiUsdsAddress: a('8'),
    skyDaiUsdsCodeHash: hex('8', 64),
    withdrawalPriceFeedAddress: a('9'),
    withdrawalPriceFeedCodeHash: hex('9', 64),
  };
  const args = Object.entries(vars).flatMap(([name, item]) => ['--var', `${name}=${item}`]);
  const spec = compileSpec(featureProjectDirectory('sky'), 'test', args);
  // Each Portal returns its underlying, DAI returns its decimals, USDS accepts the approval, the feed returns its 8
  // decimals.
  const stubs: Record<string, string> = {
    [a('1')]: returns(a('2')),
    [a('5')]: returns(a('6')),
    [a('6')]: returns(18),
    [a('7')]: returns(1),
    [a('2')]: returns(0),
    [a('8')]: returns(0),
    [a('9')]: returns(8),
  };
  const prepare = (rpc: string) => {
    for (const [target, code] of Object.entries(stubs))
      run('cast', ['rpc', 'anvil_setCode', target, code, '--rpc-url', rpc]);
  };
  const first = await computeFeaturePins(spec, undefined, prepare);
  assert.deepEqual(Object.keys(first).sort(), ['skyEscrowFactory', 'skyWithdrawalExecutor']);
  const resolver = new SpecResolver(spec);
  for (const [id, pin] of Object.entries(first)) {
    assert.equal(pin.address, resolver.address(id));
    assert.equal(pin.initcodeHash, resolver.initcodeHash(id));
    assert.equal(pin.created.length, 1);
    assert.notEqual(pin.codeHash, pin.created[0]!.codeHash);
  }
  assert.equal(first.skyWithdrawalExecutor!.created[0]!.getter, 'SUBSIDY');
  assert.equal(first.skyEscrowFactory!.created[0]!.getter, 'IMPLEMENTATION');
  // The pins depend only on the build and the inputs.
  assert.deepEqual(await computeFeaturePins(spec, undefined, prepare), first);
});

test('feature pins of the migration project come from a local deployment of its contracts', async t => {
  if (!built(['MigrationExecutor', 'MigrationSubsidy']) || anvilMissing()) {
    t.skip('needs the migration L1 build and Anvil');
    return;
  }
  const a = (digit: string) => hex(digit, 40);
  const vars: Record<string, string | number> = {
    mixer: 'oxide/test/fea-mig-pins',
    chainId: 31337,
    owner: a('f'),
    destinationPortal: a('1'),
    destinationPortalCodeHash: hex('1', 64),
    destinationUnderlying: a('2'),
    sourcePortal: a('3'),
    sourcePortalCodeHash: hex('3', 64),
    payoutToken: a('4'),
    payoutTokenCodeHash: hex('4', 64),
    priceFeed: a('5'),
    priceFeedCodeHash: hex('5', 64),
    operationExecutorCodeHash: hex('e', 64),
  };
  const args = Object.entries(vars).flatMap(([name, item]) => ['--var', `${name}=${item}`]);
  const spec = compileSpec(featureProjectDirectory('migration'), 'test', args);
  // Both Portals return the underlying, the underlying accepts the approval, the payout token returns its decimals,
  // the feed returns its 8 decimals.
  const stubs: Record<string, string> = {
    [a('1')]: returns(a('2')),
    [a('3')]: returns(a('2')),
    [a('2')]: returns(1),
    [a('4')]: returns(18),
    [a('5')]: returns(8),
  };
  const prepare = (rpc: string) => {
    for (const [target, code] of Object.entries(stubs))
      run('cast', ['rpc', 'anvil_setCode', target, code, '--rpc-url', rpc]);
  };
  const pins = await computeFeaturePins(spec, undefined, prepare);
  assert.deepEqual(Object.keys(pins), ['migrationExecutor']);
  const pin = pins.migrationExecutor!;
  assert.equal(pin.address, new SpecResolver(spec).address('migrationExecutor'));
  assert.deepEqual(
    pin.created.map(({ getter, createNonce }) => [getter, createNonce]),
    [['SUBSIDY', 1]],
  );
  assert.notEqual(pin.codeHash, pin.created[0]!.codeHash);
});

test('feature pins of the swap project come from a local deployment of its contract', async t => {
  if (!built(['SwapEscrowFactory', 'SwapEscrow']) || anvilMissing()) {
    t.skip('needs the swap L1 build and Anvil');
    return;
  }
  const a = (digit: string) => hex(digit, 40);
  const vars: Record<string, string | number> = {
    mixer: 'oxide/test/fea-swap-pins',
    chainId: 31337,
    rollupVersion: l2.rollupVersion,
    daiPortal: a('1'),
    daiPortalCodeHash: hex('1', 64),
    daiUnderlying: a('2'),
    daiCodeHash: hex('2', 64),
    usdcAddress: a('3'),
    usdcCodeHash: hex('3', 64),
    usdtAddress: a('4'),
    usdtCodeHash: hex('4', 64),
    wethAddress: a('5'),
    wethCodeHash: hex('5', 64),
    uniswapUniversalRouterAddress: a('6'),
    uniswapUniversalRouterCodeHash: hex('6', 64),
    curveThreePoolAddress: a('7'),
    curveThreePoolCodeHash: hex('7', 64),
    ethUsdFeedAddress: a('8'),
    ethUsdFeedCodeHash: hex('8', 64),
    uniswapV2DaiWethPairAddress: a('9'),
    uniswapV2DaiWethPairCodeHash: hex('9', 64),
  };
  const args = Object.entries(vars).flatMap(([name, item]) => ['--var', `${name}=${item}`]);
  const spec = compileSpec(featureProjectDirectory('swap'), 'test', args);
  // The SwapEscrow constructor requires code at the feed.
  const prepare = (rpc: string) => run('cast', ['rpc', 'anvil_setCode', a('8'), returns(8), '--rpc-url', rpc]);
  const pins = await computeFeaturePins(spec, undefined, prepare);
  assert.deepEqual(Object.keys(pins), ['swapEscrowFactory']);
  const pin = pins.swapEscrowFactory!;
  assert.equal(pin.address, new SpecResolver(spec).address('swapEscrowFactory'));
  assert.deepEqual(
    pin.created.map(({ getter, createNonce }) => [getter, createNonce]),
    [['IMPLEMENTATION', 1]],
  );
  assert.notEqual(pin.codeHash, pin.created[0]!.codeHash);
  // The pins depend only on the build and the inputs.
  assert.deepEqual(await computeFeaturePins(spec, undefined, prepare), pins);
});

for (const { project, factory, escrow, vars } of [
  {
    project: 'cctp',
    factory: 'CCTPBridgeEscrowFactory',
    escrow: 'CCTPBridgeEscrow',
    vars: {
      curveThreePoolAddress: hex('4', 40),
      curveThreePoolCodeHash: hex('4', 64),
      cctpTokenMessengerAddress: hex('5', 40),
      cctpTokenMessengerCodeHash: hex('5', 64),
      hyperEvmCctpForwarderAddress: hex('6', 40),
    },
  },
  {
    project: 'across',
    factory: 'AcrossBridgeEscrowFactory',
    escrow: 'AcrossBridgeEscrow',
    vars: {
      usdtAddress: hex('4', 40),
      usdtCodeHash: hex('4', 64),
      curveThreePoolAddress: hex('5', 40),
      curveThreePoolCodeHash: hex('5', 64),
      acrossSpokePoolAddress: hex('6', 40),
      acrossSpokePoolCodeHash: hex('6', 64),
    },
  },
]) {
  test(`feature pins of the ${project} project come from a local deployment of its contract`, async t => {
    if (!built([factory, escrow]) || anvilMissing()) {
      t.skip(`needs the ${project} L1 build and Anvil`);
      return;
    }
    const all: Record<string, string | number> = {
      mixer: `oxide/test/fea-${project}-pins`,
      chainId: 31337,
      rollupVersion: l2.rollupVersion,
      daiPortal: hex('1', 40),
      daiPortalCodeHash: hex('1', 64),
      daiUnderlying: hex('2', 40),
      daiCodeHash: hex('2', 64),
      usdcAddress: hex('3', 40),
      usdcCodeHash: hex('3', 64),
      ...vars,
    };
    const args = Object.entries(all).flatMap(([name, item]) => ['--var', `${name}=${item}`]);
    const spec = compileSpec(featureProjectDirectory(project), 'test', args);
    const id = `${project}BridgeEscrowFactory`;
    const pins = await computeFeaturePins(spec);
    assert.deepEqual(Object.keys(pins), [id]);
    const pin = pins[id]!;
    assert.equal(pin.address, new SpecResolver(spec).address(id));
    assert.deepEqual(
      pin.created.map(({ getter, createNonce }) => [getter, createNonce]),
      [['IMPLEMENTATION', 1]],
    );
    assert.notEqual(pin.codeHash, pin.created[0]!.codeHash);
    // The pins depend only on the build and the inputs.
    assert.deepEqual(await computeFeaturePins(spec), pins);
  });
}
