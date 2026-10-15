import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import {
  type ComposeRequest,
  buildEntry,
  depositStatus,
  entryPlanSha256,
  parseRequest,
  planEntry,
  publishEntry,
  resolveRecords,
  skippedDepositWarning,
  smokeRequired,
  smokeWarnings,
} from '../composer/compose_deployment.js';
import { unitDirectory } from '../lib/unit_record.js';
import { accountsUnit } from '../names/accounts.js';
import { nameCoreUnit } from '../names/name_core.js';
import { operatorUnit } from '../resolver/operator.js';
import { fleetUnit } from '../tee/fleet_record.js';
import {
  addBridge,
  addBridgeFactory,
  addChannel,
  createdWithdrawalSubsidy,
  dependsOn,
  hex,
  hostRelease,
  memoryStore,
  portal,
  seed,
  testBridgeFactory,
} from './fixtures.js';

type Json = Record<string, unknown>;
type Ref = { path: string; sha256: string };

const owner = hex('0', 39) + 'b';
const fees = {
  depositFee: '1',
  registrationMin: '100',
  registrationFee: '20',
  registrationDepositFee: '10',
  metadataUpdateFee: '5',
};

// An app deployment in an in-memory catalog: every unit's current revision, linked by its dependencies.
function fixture(seedValue?: Json) {
  const store = memoryStore();
  const { ref: bridgeRef, candidate: bridge } = addBridge(store, 'brg-v7', {}, true, seedValue);
  const factoryRef = testBridgeFactory(store);
  const hostRef = store.add('deployments/host/enc-007-abc', hostRelease('enc-007-abc'));
  const image = (name: string) => `537528034684.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${'1'.repeat(64)}`;
  const registrarRef = store.add('deployments/service/registrar', { service: 'registrar', image: image('registrar') });
  const routerRef = store.add('deployments/service/router', { service: 'router', image: image('router') });
  const fleetCandidate = (routerUrl: string, values: Json = {}) => ({
    stage: 'ready',
    requires: { bridgeFactory: dependsOn(store, 'identity', factoryRef) },
    host: hostRef,
    services: { registrar: registrarRef, router: routerRef },
    amiId: 'ami-1234abcd',
    outputs: {
      platform: {},
      services: { router_url: routerUrl, registrar_image: image('registrar'), router_image: image('router') },
      releases: { host_id: 'enc-007-abc' },
    },
    readiness: { ready: true },
    ...values,
  });
  const fleetRef = store.addRecord(fleetUnit, 'flt-v7', fleetCandidate('https://flt-v7.example'));
  const channelRef = addChannel(store, 'chn-v1');
  const accountsRef = store.addRecord(accountsUnit, 'acc-v7', {
    stage: 'deployed',
    requires: {},
    owner,
    domainOwner: owner,
    l1ChainId: 11155111,
    l1GenesisHash: hex('1', 64),
    contracts: {
      nameRegistry: hex('D', 40),
      accountMetadataRegistry: hex('E', 40),
      accountFactory: hex('0', 39) + '8',
      accountImplementation: hex('0', 39) + 'c',
    },
  });
  // The bridge's SIPAs and subsidy are the per-bridge part of name-core.
  const nameCoreContracts = (index: string) => ({
    sipaFactory: hex('0', 39) + '2',
    depositSIPA: hex(index, 39) + '3',
    registrationSIPA: hex(index, 39) + '4',
    updateMetadataSIPA: hex(index, 39) + '9',
    depositSubsidy: hex(index, 39) + 'a',
    namePortal: hex('0', 39) + '1',
    registrationController: hex('F', 40),
    entryPoint: '0x4337084d9e255ff0702461cf8895ce9e3b5ff108',
    resolver: hex('0', 39) + '5',
    resolverVerifier: hex('0', 39) + '6',
    resolverTranscript: hex('0', 39) + '7',
  });
  const nameCoreCandidate = (bridge: Ref, bridgePortal = portal, index = '0') => ({
    stage: 'deployed',
    requires: { accounts: dependsOn(store, 'identity', accountsRef), bridge: dependsOn(store, 'identity', bridge) },
    owner,
    initialBeneficiary: hex('0', 39) + 'd',
    seed: fees,
    portal: bridgePortal,
    contracts: nameCoreContracts(index),
    calls: { setRegistrationController: hex('f', 40), setResolver: hex('0', 39) + '5' },
  });
  const nameCoreRef = store.addRecord(nameCoreUnit, 'nc-v7', nameCoreCandidate(bridgeRef));
  const entry = (bridgePortal = portal) => ({
    publicKey: { x: '1', y: '2' },
    l2Address: hex('a', 64),
    url: 'https://rop-v7.example/{sender}/{data}.json',
    oxidePortal: bridgePortal.toLowerCase(),
  });
  const operatorCandidate = (nameCore: Ref, bridge: Ref, bridgePortal = portal, channel = channelRef) => ({
    stage: 'deployed',
    requires: {
      accounts: dependsOn(store, 'identity', accountsRef),
      nameCore: dependsOn(store, 'exact', nameCore),
      bridge: dependsOn(store, 'identity', bridge),
      channel: dependsOn(store, 'identity', channel),
    },
    operator: owner,
    entry: entry(bridgePortal),
    runtime: { public_url: 'https://rop-v7.example/' },
    watcherAccount: { account: hex('a', 64) },
  });
  const operatorRef = store.addRecord(operatorUnit, 'rop-v7', operatorCandidate(nameCoreRef, bridgeRef));
  const request: ComposeRequest = {
    deploymentId: 'dep-v7',
    deploymentType: 'oxide-app',
    bridge: bridgeRef,
    fleet: fleetRef,
    channel: channelRef,
    accounts: accountsRef,
    nameCore: nameCoreRef,
    operator: operatorRef,
  };
  return {
    store,
    request,
    bridge,
    channelRef,
    bridgeRef,
    factoryRef,
    hostRef,
    fleetRef,
    accountsRef,
    nameCoreRef,
    operatorRef,
    fleetCandidate,
    nameCoreCandidate,
    operatorCandidate,
  };
}

// The bridge deployment of an app request's bridge and fleet, with or without a channel.
function bridgeRequest(request: ComposeRequest, channel?: Ref): ComposeRequest {
  return {
    deploymentId: request.deploymentId,
    deploymentType: 'oxide-bridge',
    bridge: request.bridge,
    fleet: request.fleet,
    ...(channel ? { channel } : {}),
  };
}

const live = { warnings: [] };
const meta = { gitSha: 'a'.repeat(40), deployedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };
const later = { gitSha: 'b'.repeat(40), deployedAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z' };

test('the request must name a deployment ID and exactly the receipts its type requires', () => {
  const ref = (component: string, id: string) => ({
    path: `oxide-poc/dev/deployments/${component}/${id}/${'a'.repeat(64)}.json`,
    sha256: 'a'.repeat(64),
  });
  const [bridge, fleet, channel] = [ref('bridge', 'brg-v7'), ref('fleet', 'flt-v7'), ref('channel', 'chn-v1')];
  const parse = (type: string, refs: unknown[], id = 'dep-v7') => parseRequest(id, type, refs, 'dev');
  assert.equal(parse('oxide-bridge', [bridge, fleet]).deploymentId, 'dep-v7');
  assert.equal(parse('oxide-bridge', [bridge, fleet]).channel, undefined);
  assert.deepEqual(parse('oxide-bridge', [bridge, fleet, channel]).channel, channel);
  assert.throws(() => parse('oxide-bridge', [bridge, fleet, channel, ref('accounts', 'acc-v7')]), /takes 2 or 3 receipt references/);
  assert.throws(() => parse('oxide-app', [bridge, fleet, channel]), /takes exactly 6 receipt references/);
  assert.throws(() => parse('oxide-bridge', [bridge, channel, fleet]), /wrong component/);
  assert.throws(() => parse('oxide-bridge', [bridge, ref('fleet', 'flt-v7/plans')]), /not a fleet revision/);
  assert.throws(() => parse('oxide-relayed', [bridge, fleet, channel]), /unknown deployment type/);
  assert.throws(() => parse('oxide-max', []), /unknown deployment type/);
  assert.equal(parse('oxide-bridge', [bridge, fleet], 'sky-v7').deploymentId, 'sky-v7');
  assert.throws(() => parse('oxide-bridge', [bridge, fleet], 'brg-v7'), /unit IDs must be distinct/);
  assert.throws(() => parse('oxide-bridge', [bridge, ref('fleet', 'brg-v7')]), /unit IDs must be distinct/);
  assert.equal(parse('oxide-bridge', [bridge, fleet], 'dep-prod-007').deploymentId, 'dep-prod-007');
  assert.throws(() => parse('oxide-bridge', [bridge, fleet], 'dep_prod_007'), /lowercase DNS label/);
});

test('an app entry has the ordered public field list', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  const entry = buildEntry(records, live, meta) as Json;
  assert.deepEqual(Object.keys(entry), [
    'deploymentId',
    'bridgeId',
    'deploymentType',
    'warnings',
    'gitSha',
    'deployedAt',
    'deployedAtBlock',
    'updatedAt',
    'chainId',
    'token',
    'underlying',
    'portal',
    'teeRegistry',
    'portalFactory',
    'l2Token',
    'rollupVersion',
    'certManager',
    'nitroValidator',
    'fpcFunder',
    'fpcBeneficiary',
    'fpcBeneficiarySalt',
    'proverSubsidy',
    'withdrawalSubsidy',
    'plainWithdrawalExecutor',
    'firstProverProofSubmitter',
    'frozenNotesRefundVerifier',
    'frozenDepositRefundVerifier',
    'unprocessedDepositRefundVerifier',
    'frozenNotesRefundVkSha256',
    'frozenDepositRefundVkSha256',
    'unprocessedDepositRefundVkSha256',
    'pcr0',
    'enclaveUrl',
    'operationExecutor',
    'l2Broadcaster',
    'withdrawalProtocol',
    'nameRegistry',
    'accountMetadataRegistry',
    'registrationController',
    'namePortal',
    'sipaFactory',
    'sipaRecoveryProtocol',
    'depositSIPAImplementation',
    'registrationSIPAImplementation',
    'updateMetadataSIPAImplementation',
    'depositSubsidy',
    'sipaResolver',
    'resolverProofVerifier',
    'zkTranscriptLib',
    'accountFactory',
    'entryPoint',
    'paymaster',
    'resolverGatewayUrl',
    'resolverOperator',
    'ensDomain',
    'ensNode',
    'accountServiceUrl',
  ]);
  assert.ok(Object.values(entry).every(value => typeof value === 'string' || Array.isArray(value)));
  assert.equal(entry.deploymentId, 'dep-v7');
  assert.equal(entry.bridgeId, 'brg-v7');
  assert.equal(entry.deployedAtBlock, records.bridge.portalDeployment.blockNumber);
  assert.equal(entry.sipaRecoveryProtocol, 'account');
  assert.equal(entry.token, hex('5', 40));
  assert.equal(entry.underlying, hex('5', 40));
  assert.equal(entry.withdrawalSubsidy, records.bridge.withdrawalSubsidy);
  assert.equal(entry.pcr0, 'ab'.repeat(48));
  // The TEE contracts come from the bridge factory.
  assert.equal(entry.teeRegistry, hex('7', 40));
  assert.equal(entry.portalFactory, hex('6', 40));
  assert.equal(entry.certManager, hex('c', 40));
  assert.equal(entry.nitroValidator, hex('d', 40));
  assert.equal(entry.portalOwner, undefined);
  assert.equal(entry.enclaveUrl, 'https://flt-v7.example/rpc');
  assert.equal(entry.operationExecutor, hex('B', 40));
  assert.equal(entry.l2Broadcaster, hex('c', 64));
  assert.equal(entry.withdrawalProtocol, 'l1-operation');
  assert.equal(entry.relayerAddress, undefined);
  assert.equal(entry.zkTranscriptLib, hex('0', 39) + '7');
  assert.equal(entry.resolverGatewayUrl, 'https://rop-v7.example/{sender}/{data}.json');
  assert.equal(entry.nameRegistry, hex('D', 40));
  assert.equal(entry.accountFactory, hex('0', 39) + '8');
  assert.equal(entry.resolverOperator, owner);
});

test('a bridge entry stops at its own fields, and a channel adds only the channel fields', () => {
  const { store, request } = fixture();
  const bridge = buildEntry(resolveRecords(bridgeRequest(request), store), live, meta) as Json;
  assert.equal(bridge.deploymentType, 'oxide-bridge');
  assert.equal(Object.keys(bridge).at(-1), 'enclaveUrl');
  assert.equal(bridge.operationExecutor, undefined);
  assert.equal(bridge.withdrawalProtocol, undefined);
  const withChannel = buildEntry(resolveRecords(bridgeRequest(request, request.channel), store), live, meta) as Json;
  assert.equal(withChannel.deploymentType, 'oxide-bridge');
  assert.equal(Object.keys(withChannel).at(-1), 'withdrawalProtocol');
  assert.equal(withChannel.operationExecutor, hex('B', 40));
  assert.equal(withChannel.l2Broadcaster, hex('c', 64));
  assert.equal(withChannel.nameRegistry, undefined);
});

test('a Sky bridge publishes the pinned DAI as its token and sUSDS as its underlying', () => {
  const pin = (digit: string) => ({ address: hex(digit, 40), codeHash: hex(digit, 64) });
  const { withdrawalFee: _fee, ...skySeed } = seed;
  const { store, request } = fixture({
    ...skySeed,
    withdrawalExecutor: {
      kind: 'sky',
      dai: pin('D'),
      usds: pin('E'),
      sUsds: { address: seed.underlyingAddress, codeHash: seed.underlyingCodeHash },
      daiUsds: pin('F'),
      daiPortal: pin('A'),
      fpcFunder: pin('B'),
    },
  });
  const entry = buildEntry(resolveRecords(bridgeRequest(request, request.channel), store), live, meta) as Json;
  assert.equal(entry.token, hex('D', 40));
  assert.equal(entry.underlying, hex('5', 40));
});

test('catalog checks reject records that do not form one deployment', () => {
  const stale = fixture();
  stale.store.addRecord(
    fleetUnit,
    'flt-v7',
    stale.fleetCandidate('https://flt-v7.example', { amiId: 'ami-5678abcd' }),
    { previous: stale.fleetRef },
  );
  assert.throws(() => resolveRecords(stale.request, stale.store), /fleet's current revision/);

  const superseded = fixture();
  superseded.store.addRecord(
    bridgeUnit,
    'brg-v7',
    { ...superseded.bridge, proverSubsidy: hex('D', 40) },
    { previous: superseded.bridgeRef },
  );
  assert.throws(
    () => resolveRecords(superseded.request, superseded.store),
    /bridge reference is not the bridge's current revision/,
  );

  // A channel serves one L2: one on another rollup cannot serve this bridge, with or without the app units.
  const elsewhere = fixture();
  const otherPair = addChannel(elsewhere.store, 'chn-v2', { rollupVersion: '7', rollup: hex('3', 40) });
  assert.throws(
    () => resolveRecords(bridgeRequest(elsewhere.request, otherPair), elsewhere.store),
    /channel is on another L2 than the bridge/,
  );
  assert.throws(
    () => resolveRecords({ ...elsewhere.request, channel: otherPair }, elsewhere.store),
    /channel is on another L2 than the bridge/,
  );

  // The operator watches one channel; an app entry must name that one.
  const otherChannel = fixture();
  const sameL2 = addChannel(otherChannel.store, 'chn-v2');
  assert.throws(
    () => resolveRecords({ ...otherChannel.request, channel: sameL2 }, otherChannel.store),
    /operator watches another channel than the entry/,
  );

  const offChain = fixture();
  const offChainBridge = offChain.store.add(unitDirectory('bridge', 'brg-v7'), {
    ...offChain.store.read(offChain.bridgeRef.path),
    l1ChainId: 1,
  });
  offChain.store.setCurrent(unitDirectory('bridge', 'brg-v7'), offChainBridge);
  assert.throws(
    () => resolveRecords({ ...offChain.request, bridge: offChainBridge }, offChain.store),
    /bridge receipt was deployed on another chain than its environment/,
  );

  // The operator configured its watcher from one exact name-core revision.
  const movedCore = fixture();
  const revisedCore = movedCore.store.addRecord(
    nameCoreUnit,
    'nc-v7',
    { ...movedCore.nameCoreCandidate(movedCore.bridgeRef), seed: { ...fees, depositFee: '2' } },
    { previous: movedCore.nameCoreRef },
  );
  assert.throws(
    () => resolveRecords({ ...movedCore.request, nameCore: revisedCore }, movedCore.store),
    /operator serves another name-core revision/,
  );

  const strayEntry = fixture();
  const strayOperator = strayEntry.store.addRecord(
    operatorUnit,
    'rop-v7',
    strayEntry.operatorCandidate(strayEntry.nameCoreRef, strayEntry.bridgeRef, hex('3', 40)),
    { previous: strayEntry.operatorRef },
  );
  assert.throws(
    () => resolveRecords({ ...strayEntry.request, operator: strayOperator }, strayEntry.store),
    /operator entry points at another Portal/,
  );
});

test('a new bridge moves name-core and the operator to new revisions under the same IDs', () => {
  const f = fixture();
  const { store } = f;
  const otherPortal = hex('E', 40);
  const next = addBridge(store, 'brg-v8', {
    portal: otherPortal,
    l2Deployment: {
      ...(f.bridge.l2Deployment as Json),
      immutables: { ...((f.bridge.l2Deployment as Json).immutables as Json), portal: otherPortal },
    },
  });
  const nextHost = store.add('deployments/host/enc-008-abc', hostRelease('enc-008-abc'));
  const nextFleet = store.addRecord(fleetUnit, 'flt-v8', { ...f.fleetCandidate('https://flt-v8.example'), host: nextHost });
  // The channel is on the same L2, so the new bridge can share it. Until name-core serves the new bridge, the old
  // revisions do not compose with it.
  const moved = { ...f.request, deploymentId: 'dep-v8', bridge: next.ref, fleet: nextFleet };
  assert.throws(() => resolveRecords(moved, store), /name-core serves another bridge/);
  const core = store.addRecord(nameCoreUnit, 'nc-v7', f.nameCoreCandidate(next.ref, otherPortal, '1'), {
    previous: f.nameCoreRef,
  });
  assert.throws(() => resolveRecords({ ...moved, nameCore: core }, store), /operator serves another name-core/);
  const operator = store.addRecord(operatorUnit, 'rop-v7', f.operatorCandidate(core, next.ref, otherPortal), {
    previous: f.operatorRef,
  });
  const records = resolveRecords({ ...moved, nameCore: core, operator }, store);
  const entry = buildEntry(records, live, meta) as Json;
  assert.equal(entry.portal, otherPortal);
  assert.equal(entry.operationExecutor, hex('B', 40));
  assert.equal(entry.nameRegistry, hex('D', 40));
  assert.equal(entry.depositSIPAImplementation, hex('1', 39) + '3');
  assert.equal(entry.resolverOperator, owner);
});

// Smoke evidence whose deposit step ran, or was skipped because no relayer served the Portal.
function smokeEvidence(f: ReturnType<typeof fixture>, status: 'passed' | 'skipped') {
  return {
    accounts: f.accountsRef,
    nameCore: f.nameCoreRef,
    operator: f.operatorRef,
    bridge: f.bridgeRef,
    fundedDeposit: status === 'passed' ? { status, relayer: 'rly-v7' } : { status, reason: 'no relayer serves the Portal' },
  };
}

test('an app entry needs a fresh smoke when a deposit-path unit moves', () => {
  const f = fixture();
  const records = resolveRecords(f.request, f.store);
  assert.equal(smokeRequired(f.store, records), true);
  const smoke = smokeEvidence(f, 'passed');
  publishEntry(f.store, planEntry(f.store, records, buildEntry(records, live, meta), smoke));
  assert.equal(smokeRequired(f.store, records), false);
  // A fleet revision is off the deposit path: the entry moves and keeps its smoke.
  const fleet = f.store.addRecord(fleetUnit, 'flt-v7', f.fleetCandidate('https://flt-v7.example', { amiId: 'ami-5678abcd' }), {
    previous: f.fleetRef,
  });
  const fleetMoved = resolveRecords({ ...f.request, fleet }, f.store);
  assert.equal(smokeRequired(f.store, fleetMoved), false);
  const revision = publishEntry(f.store, planEntry(f.store, fleetMoved, buildEntry(fleetMoved, live, later)));
  assert.deepEqual(revision.record.smoke, smoke);
  // A new operator revision needs a fresh one.
  const operator = f.store.addRecord(
    operatorUnit,
    'rop-v7',
    { ...f.operatorCandidate(f.nameCoreRef, f.bridgeRef), runtime: { public_url: 'https://rop-v7.example/v2' } },
    { previous: f.operatorRef },
  );
  assert.equal(smokeRequired(f.store, resolveRecords({ ...f.request, fleet, operator }, f.store)), true);
});

test('a skipped deposit is reused until a relayer serves it, then a pass publishes a revision', () => {
  const f = fixture();
  const records = resolveRecords(f.request, f.store);
  const skipped = smokeEvidence(f, 'skipped');
  const passed = smokeEvidence(f, 'passed');
  assert.equal(depositStatus(skipped), 'skipped');
  assert.deepEqual(smokeWarnings(skipped), [skippedDepositWarning]);
  assert.deepEqual(smokeWarnings(passed), []);
  assert.deepEqual(smokeWarnings(undefined), []);
  assert.throws(() => depositStatus({ ...passed, fundedDeposit: { relayerTxHash: hex('1', 64) } }), /passed or skipped/);
  assert.throws(() => depositStatus({ ...passed, fundedDeposit: { status: 'failed' } }), /passed or skipped/);

  const warned = { ...live, warnings: [skippedDepositWarning] };
  const first = publishEntry(f.store, planEntry(f.store, records, buildEntry(records, warned, meta), skipped));
  assert.deepEqual(first.record.entry.warnings, [skippedDepositWarning]);
  assert.deepEqual(first.record.smoke, skipped);
  // An unchanged skip is reused until a relayer serves this Portal.
  assert.equal(smokeRequired(f.store, records), false);
  assert.equal(smokeRequired(f.store, records, { ref: f.bridgeRef, inSnapshot: false }), true);
  assert.equal(planEntry(f.store, records, buildEntry(records, warned, later)).changed, false);
  // Another skip changes nothing in the entry, so nothing is published.
  assert.equal(planEntry(f.store, records, buildEntry(records, warned, later), skipped).changed, false);
  // A pass clears the warning and publishes a revision under the same unit refs.
  const plan = planEntry(f.store, records, buildEntry(records, live, later), passed);
  assert.equal(plan.changed, true);
  const second = publishEntry(f.store, plan);
  assert.deepEqual(second.record.previous, first.ref);
  assert.deepEqual(second.record.entry.warnings, []);
  assert.deepEqual(second.record.smoke, passed);
  assert.equal(smokeRequired(f.store, records), false);
});

test('a bridge periphery revision composes with the same fleet, host, channel and name units', () => {
  const { store, request, bridge, bridgeRef } = fixture();
  const executor = hex('9', 39) + '1';
  const revisionRef = store.addRecord(
    bridgeUnit,
    'brg-v7',
    {
      ...bridge,
      sourceCommit: 'b'.repeat(40),
      plainWithdrawalExecutor: executor,
      withdrawalSubsidy: createdWithdrawalSubsidy(executor),
      peripheryDeployment: {
        ...(bridge.peripheryDeployment as Json),
        plainWithdrawalExecutor: {
          blockNumber: '1',
          transactionHash: hex('8', 64),
          blockHash: hex('9', 64),
          codeHash: hex('d', 64),
        },
        withdrawalSubsidy: {
          blockNumber: '1',
          transactionHash: hex('8', 64),
          blockHash: hex('9', 64),
          codeHash: hex('3', 64),
        },
      },
      retiredExecutors: [
        {
          plainWithdrawalExecutor: bridge.plainWithdrawalExecutor,
          withdrawalSubsidy: bridge.withdrawalSubsidy,
          revision: bridgeRef,
        },
      ],
    },
    { previous: bridgeRef },
  );
  const records = resolveRecords({ ...request, bridge: revisionRef }, store);
  const entry = buildEntry(records, live, meta);
  assert.equal(entry.plainWithdrawalExecutor, executor);
  assert.equal(entry.portal, portal);

  const otherPortal = hex('E', 40);
  const otherBridge = store.addRecord(bridgeUnit, 'brg-v7', {
    ...bridge,
    portal: otherPortal,
    l2Deployment: {
      ...(bridge.l2Deployment as Json),
      immutables: { ...((bridge.l2Deployment as Json).immutables as Json), portal: otherPortal },
    },
  });
  assert.throws(() => resolveRecords({ ...request, bridge: otherBridge }, store), /name-core serves another bridge/);
});

test('the fleet must run the bridge factory PCR0 and register on its TeeRegistry', () => {
  // A fleet of another bridge factory does not serve the bridge, even with the same PCR0.
  const otherFactory = fixture();
  const factory = addBridgeFactory(otherFactory.store, 'bfc-v2', otherFactory.hostRef, { teeRegistry: hex('3', 40) });
  const foreign = otherFactory.store.addRecord(fleetUnit, 'flt-v7', {
    ...otherFactory.fleetCandidate('https://flt-v7.example'),
    requires: { bridgeFactory: dependsOn(otherFactory.store, 'identity', factory.ref) },
  });
  assert.throws(
    () => resolveRecords({ ...otherFactory.request, fleet: foreign }, otherFactory.store),
    /fleet serves another bridge factory than the bridge/,
  );

  // A host release with another PCR0 cannot register on the TeeRegistry.
  const otherPcr0 = fixture();
  const host = otherPcr0.store.add('deployments/host/enc-009-abc', hostRelease('enc-009-abc', { pcr0: 'CD'.repeat(48) }));
  const measured = otherPcr0.store.addRecord(fleetUnit, 'flt-v7', {
    ...otherPcr0.fleetCandidate('https://flt-v7.example'),
    host,
  });
  assert.throws(
    () => resolveRecords({ ...otherPcr0.request, fleet: measured }, otherPcr0.store),
    /fleet host release PCR0 differs from the bridge factory PCR0/,
  );

  // A fleet always requires a bridge factory: one that names only a TeeRegistry is not a fleet record.
  const unbound = fixture();
  assert.throws(
    () =>
      unbound.store.addRecord(fleetUnit, 'flt-v7', {
        ...unbound.fleetCandidate('https://flt-v7.example'),
        requires: {},
        teeRegistry: { l1ChainId: 11155111, address: hex('7', 40) },
      }),
    /bridgeFactory|bridge factory/,
  );
});

test('an entry revision is published only when a field other than provenance changes', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  const first = planEntry(store, records, buildEntry(records, live, meta));
  assert.equal(first.changed, true);
  const published = publishEntry(store, first);
  assert.deepEqual(Object.keys(published.record).slice(0, 8), [
    'kind',
    'id',
    'environment',
    'stage',
    'anchorSha256',
    'previous',
    'requires',
    'entry',
  ]);
  assert.equal(published.record.stage, 'composed');
  assert.deepEqual(Object.keys(published.record.requires), ['bridge', 'fleet', 'channel', 'accounts', 'nameCore', 'operator']);
  assert.deepEqual(published.record.requires.channel?.ref, request.channel);
  assert.equal(published.record.requires.channel?.pin, 'exact');
  assert.equal(published.record.requires.bridge?.pin, 'exact');
  assert.equal(
    store.keys().some(key => key.includes('/requests/')),
    false,
  );

  assert.equal(planEntry(store, records, buildEntry(records, live, later)).changed, false);
  const warned = planEntry(store, records, buildEntry(records, { ...live, warnings: ['rollup-not-canonical'] }, later));
  assert.equal(warned.changed, true);
  const second = publishEntry(store, warned);
  assert.deepEqual(second.record.previous, published.ref);
  assert.equal(second.record.entry.deployedAt, meta.deployedAt);
  assert.equal(second.record.entry.updatedAt, later.updatedAt);

  const bridgeRecords = resolveRecords(bridgeRequest(request), store);
  assert.throws(
    () => planEntry(store, bridgeRecords, buildEntry(bridgeRecords, live, later)),
    /a bridge would drop what an app deployment committed to/,
  );
  const raised = { ...bridgeRecords, request: { ...bridgeRecords.request, deploymentId: 'dep-v17' } };
  publishEntry(store, planEntry(store, raised, buildEntry(raised, live, meta)));
  const full = { ...records, request: { ...records.request, deploymentId: 'dep-v17' } };
  assert.equal(planEntry(store, full, buildEntry(full, live, later)).candidate.entry.deploymentType, 'oxide-app');

  const fresh = { ...records, request: { ...records.request, deploymentId: 'dep-v27' } };
  assert.throws(
    () => planEntry(store, fresh, buildEntry(fresh, { ...live, warnings: ['portal-frozen'] }, meta)),
    /Portal is frozen/,
  );
  assert.ok(planEntry(store, records, buildEntry(records, { ...live, warnings: ['portal-frozen'] }, later)).changed);
});

test('an entry can gain a channel and the app units, but never lose them or change its channel', () => {
  const { store, request, channelRef } = fixture();
  const plain = resolveRecords(bridgeRequest(request), store);
  const first = publishEntry(store, planEntry(store, plain, buildEntry(plain, live, meta)));
  assert.equal(first.record.requires.channel, undefined);
  // Adding a channel later is a new revision that brings the entry into the environment list.
  const withChannel = resolveRecords(bridgeRequest(request, channelRef), store);
  const gained = publishEntry(store, planEntry(store, withChannel, buildEntry(withChannel, live, later)));
  assert.equal(gained.published, true);
  assert.deepEqual(gained.record.previous, first.ref);
  assert.equal((gained.record.entry as Json).withdrawalProtocol, 'l1-operation');
  assert.deepEqual(gained.record.requires.channel?.ref, channelRef);
  // Removing it is rejected.
  assert.throws(
    () => planEntry(store, plain, buildEntry(plain, live, later)),
    /a bridge would drop what a bridge with a channel committed to/,
  );
  // So is another channel, even on the same L2.
  const other = addChannel(store, 'chn-v2');
  const swapped = resolveRecords(bridgeRequest(request, other), store);
  assert.throws(() => planEntry(store, swapped, buildEntry(swapped, live, later)), /channel is fixed for dep-v7/);
  // The app units on the same channel are accepted; dropping back to the bridge is not.
  const full = resolveRecords(request, store);
  assert.equal(publishEntry(store, planEntry(store, full, buildEntry(full, live, later))).published, true);
  assert.throws(
    () => planEntry(store, withChannel, buildEntry(withChannel, live, later)),
    /a bridge with a channel would drop what an app deployment committed to/,
  );
});

test('the plan digest ignores provenance but detects a changed warning', () => {
  const { store, request } = fixture();
  const entry = buildEntry(resolveRecords(request, store), live, meta);
  assert.equal(
    entryPlanSha256(entry),
    entryPlanSha256({ ...entry, gitSha: 'b'.repeat(40), deployedAt: later.deployedAt, updatedAt: later.updatedAt }),
  );
  assert.notEqual(entryPlanSha256(entry), entryPlanSha256({ ...entry, warnings: [skippedDepositWarning] }));
});

test('a deployment ID stays on its bridge, and several IDs can share one bridge and one channel', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  publishEntry(store, planEntry(store, records, buildEntry(records, live, meta)));
  const second = resolveRecords({ ...bridgeRequest(request, request.channel), deploymentId: 'dep-v17' }, store);
  const shared = publishEntry(store, planEntry(store, second, buildEntry(second, live, meta)));
  assert.equal(shared.published, true);
  assert.deepEqual(shared.record.requires.channel?.ref, request.channel);

  const other = addBridge(store, 'brg-v8');
  const moved = {
    ...records,
    bridge: readBridge(store, other.ref),
    request: { ...records.request, bridge: other.ref },
  };
  assert.throws(
    () => planEntry(store, moved, buildEntry(moved, live, later)),
    /bridge is fixed for dep-v7; a new value needs a new deployment ID/,
  );
});
