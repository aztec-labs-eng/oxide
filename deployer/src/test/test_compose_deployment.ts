import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';

import { bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import {
  type ComposeRequest,
  buildEntry,
  composeDeployment,
  depositStatus,
  entryPlanSha256,
  entryUnit,
  isApp,
  namesSkipped,
  parseRequest,
  planEntry,
  publishEntry,
  resolveRecords,
  skippedDepositWarning,
  skippedNamesWarning,
  noSipaBroadcasterReason,
  smokeRequired,
  smokeWarnings,
  upgradeEntry,
  verifySmokeEvidence,
} from '../composer/compose_deployment.js';
import { forwardingTableUnit } from '../forwarding_table/forwarding_table.js';
import { root } from '../lib/commands.js';
import { readCurrent, unitDirectory } from '../lib/unit_record.js';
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
  forwardingTableCandidate,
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
  feeTokenAddress: seed.underlyingAddress,
  feeTokenCodeHash: seed.underlyingCodeHash,
  registrationMin: '100',
  registrationFee: '20',
};
const tableAddress = hex('7', 39) + 'a';
const susdsToken = hex('4', 40);
const susdsPortal = hex('3', 40);

// A bridge of `token` at `bridgePortal`, with its L2 token bound to that Portal.
function otherBridge(store: ReturnType<typeof memoryStore>, id: string, bridgePortal: string, token = seed.underlyingAddress) {
  const base = addBridge(store, `${id}-base`);
  return addBridge(
    store,
    id,
    {
      portal: bridgePortal,
      l2Deployment: {
        ...(base.candidate.l2Deployment as Json),
        immutables: { ...((base.candidate.l2Deployment as Json).immutables as Json), portal: bridgePortal },
      },
    },
    true,
    { ...seed, underlyingAddress: token },
  );
}

// An app deployment in an in-memory catalog: every unit's current revision, linked by its dependencies.
function fixture(seedValue?: Json) {
  const store = memoryStore();
  const { ref: bridgeRef, candidate: bridge } = addBridge(store, 'brg-dai-v7', {}, true, seedValue);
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
  type Rows = Parameters<typeof forwardingTableCandidate>[1];
  const daiRow = { dai: { ref: bridgeRef, id: 'brg-dai-v7' } };
  const tableCandidate = (rows: Rows = daiRow, values: Json = {}) => forwardingTableCandidate(store, rows, values);
  const tableRef = store.addRecord(forwardingTableUnit, 'ftb-v7', tableCandidate());
  const nameCoreCandidate = (values: Json = {}, table: Ref = tableRef) => ({
    stage: 'deployed',
    requires: { accounts: dependsOn(store, 'identity', accountsRef), forwardingTable: dependsOn(store, 'exact', table) },
    owner,
    initialBeneficiary: owner,
    forwardingTable: tableAddress,
    feeTokenFunder: hex('f', 40),
    depositSubsidies: { dai: hex('0', 39) + 'a' },
    seed: fees,
    contracts: {
      sipaFactory: hex('0', 39) + '2',
      depositSIPA: hex('0', 39) + '3',
      registrationSIPA: hex('0', 39) + '4',
      addPasskeySIPA: hex('0', 38) + '1e',
      namePortal: hex('0', 39) + '1',
      registrationController: hex('F', 40),
      entryPoint: '0x4337084d9e255ff0702461cf8895ce9e3b5ff108',
      resolver: hex('0', 39) + '5',
      resolverVerifier: hex('0', 39) + '6',
      resolverTranscript: hex('0', 39) + '7',
    },
    calls: { setRegistrationController: hex('f', 40), setResolver: hex('0', 39) + '5' },
    ...values,
  });
  const nameCoreRef = store.addRecord(nameCoreUnit, 'nc-v7', nameCoreCandidate());
  const operatorCandidate = (forwardingTable: Ref, entryTable = tableAddress, channel = channelRef, nameCore: Ref = nameCoreRef) => ({
    stage: 'deployed',
    requires: {
      accounts: dependsOn(store, 'identity', accountsRef),
      nameCore: dependsOn(store, 'exact', nameCore),
      forwardingTable: dependsOn(store, 'identity', forwardingTable),
      channel: dependsOn(store, 'identity', channel),
    },
    operator: owner,
    entry: {
      publicKey: { x: '1', y: '2' },
      l2Address: hex('a', 64),
      url: 'https://rop-v7.example/{sender}/{data}.json',
      forwardingTable: entryTable,
    },
    runtime: { public_url: 'https://rop-v7.example/' },
    watcherAccount: { account: hex('a', 64) },
  });
  const operatorRef = store.addRecord(operatorUnit, 'rop-v7', operatorCandidate(tableRef));
  const request: ComposeRequest = {
    deploymentId: 'dep-v7',
    deploymentType: 'oxide-app',
    bridges: [{ key: 'dai', ref: bridgeRef }],
    fleet: fleetRef,
    channel: channelRef,
    accounts: accountsRef,
    nameCore: nameCoreRef,
    forwardingTable: tableRef,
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
    tableRef,
    operatorRef,
    fleetCandidate,
    nameCoreCandidate,
    tableCandidate,
    operatorCandidate,
  };
}

// The bridge deployment of an app request's first bridge and fleet, with or without a channel.
function bridgeRequest(request: ComposeRequest, channel?: Ref): ComposeRequest {
  return {
    deploymentId: request.deploymentId,
    deploymentType: 'oxide-bridge',
    bridges: [{ key: null, ref: request.bridges[0]!.ref }],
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
  const bridge = ref('bridge', 'brg-v7');
  const fleet = ref('fleet', 'flt-v7');
  const channel = ref('channel', 'chn-v1');
  const app = {
    bridges: { susds: ref('bridge', 'brg-susds-v7'), dai: bridge },
    fleet,
    channel,
    accounts: ref('accounts', 'acc-v7'),
    nameCore: ref('name-core', 'nc-v7'),
    forwardingTable: ref('forwarding-table', 'ftb-v7'),
    operator: ref('resolver-operator', 'rop-v7'),
  };
  const parse = (type: string, refs: Json, id = 'dep-v7') => parseRequest(id, type, refs as never, 'dev');
  assert.equal(parse('oxide-bridge', { bridge, fleet }).deploymentId, 'dep-v7');
  assert.equal(parse('oxide-bridge', { bridge, fleet }).channel, undefined);
  assert.deepEqual(parse('oxide-bridge', { bridge, fleet }).bridges, [{ key: null, ref: bridge }]);
  assert.deepEqual(parse('oxide-bridge', { bridge, fleet, channel }).channel, channel);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet, accounts: app.accounts }), /oxide-bridge takes one bridge/);
  assert.throws(() => parse('oxide-bridge', { bridges: app.bridges, fleet }), /oxide-bridge takes one bridge/);
  // An app lists its row bridges in key order.
  assert.deepEqual(
    parse('oxide-app', app).bridges.map(item => item.key),
    ['dai', 'susds'],
  );
  assert.throws(() => parse('oxide-app', { ...app, forwardingTable: undefined }), /oxide-app takes the row bridges/);
  assert.throws(() => parse('oxide-app', { ...app, bridges: { DAI: bridge } }), /invalid forwarding-table row key/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet: channel }), /wrong component/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet: ref('fleet', 'flt-v7/plans') }), /not a fleet revision/);
  assert.throws(() => parse('oxide-relayed', { bridge, fleet }), /unknown deployment type/);
  assert.equal(parse('oxide-bridge', { bridge, fleet }, 'sky-v7').deploymentId, 'sky-v7');
  assert.throws(() => parse('oxide-bridge', { bridge, fleet }, 'brg-v7'), /unit IDs must be distinct/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet: ref('fleet', 'brg-v7') }), /unit IDs must be distinct/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet }, 'dep_prod_007'), /lowercase DNS label/);
});

test('an app entry has the ordered public field list, with a list of bridges', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  const entry = buildEntry(records, live, meta) as Json;
  assert.deepEqual(Object.keys(entry), [
    'deploymentId',
    'deploymentType',
    'warnings',
    'gitSha',
    'deployedAt',
    'updatedAt',
    'chainId',
    'rollupVersion',
    'teeRegistry',
    'portalFactory',
    'portalOwner',
    'certManager',
    'nitroValidator',
    'pcr0',
    'enclaveUrl',
    'bridges',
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
    'addPasskeySIPAImplementation',
    'forwardingTable',
    'feeToken',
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
  const [bridge] = entry.bridges as Json[];
  assert.deepEqual(Object.keys(bridge!), [
    'key',
    'bridgeId',
    'deployedAtBlock',
    'token',
    'underlying',
    'underlyingCodeHash',
    'portal',
    'portalCodeHash',
    'l2Token',
    'l2TokenImmutables',
    'fpcFunder',
    'fpcBeneficiary',
    'fpcBeneficiarySalt',
    'proverSubsidy',
    'withdrawalSubsidy',
    'plainWithdrawalExecutor',
    'firstProverProofSubmitter',
    'frozenNotesRefundVerifier',
    'frozenDepositsRefundVerifier',
    'unprocessedDepositRefundVerifier',
    'frozenNotesRefundVkSha256',
    'frozenDepositsRefundVkSha256',
    'unprocessedDepositRefundVkSha256',
    'depositSubsidy',
  ]);
  assert.ok(Object.values(entry).every(value => typeof value === 'string' || Array.isArray(value)));
  assert.equal(entry.deploymentId, 'dep-v7');
  assert.equal(bridge!.key, 'dai');
  assert.equal(bridge!.bridgeId, 'brg-dai-v7');
  assert.equal(bridge!.deployedAtBlock, records.bridges[0]!.bridge.portalDeployment.blockNumber);
  assert.equal(bridge!.token, hex('5', 40));
  assert.equal(bridge!.underlying, hex('5', 40));
  assert.equal(bridge!.withdrawalSubsidy, records.bridges[0]!.bridge.withdrawalSubsidy);
  // The inputs that a root which reuses this Portal needs: its code hash, the underlying's code hash and the owner.
  assert.equal(bridge!.portalCodeHash, records.bridges[0]!.bridge.portalDeployment.codeHash);
  assert.equal(bridge!.underlyingCodeHash, seed.underlyingCodeHash);
  assert.equal(entry.portalOwner, records.bridgeFactory.owner);
  assert.equal(entry.sipaRecoveryProtocol, 'account');
  assert.equal(entry.forwardingTable, tableAddress);
  assert.equal(entry.feeToken, seed.underlyingAddress);
  assert.equal(entry.pcr0, 'ab'.repeat(48));
  // The TEE contracts come from the bridge factory.
  assert.equal(entry.teeRegistry, hex('7', 40));
  assert.equal(entry.portalFactory, hex('6', 40));
  assert.equal(entry.certManager, hex('c', 40));
  assert.equal(entry.nitroValidator, hex('d', 40));
  assert.equal(entry.enclaveUrl, 'https://flt-v7.example/rpc');
  assert.equal(entry.operationExecutor, hex('B', 40));
  assert.equal(entry.l2Broadcaster, hex('c', 64));
  assert.equal(entry.withdrawalProtocol, 'l1-operation');
  assert.equal(entry.zkTranscriptLib, hex('0', 39) + '7');
  assert.equal(entry.resolverGatewayUrl, 'https://rop-v7.example/{sender}/{data}.json');
  assert.equal(entry.nameRegistry, hex('D', 40));
  assert.equal(entry.accountFactory, hex('0', 39) + '8');
  assert.equal(entry.resolverOperator, owner);
});

test('an app entry names the zero address for a name-core revision without an add-passkey SIPA', () => {
  const { store, request, nameCoreCandidate, operatorCandidate, tableRef } = fixture();
  const candidate = nameCoreCandidate();
  const { addPasskeySIPA: _, ...current } = candidate.contracts;
  const contracts = { ...current, userOpSIPA: hex('0', 38) + '1d' };
  const nameCore = store.addRecord(nameCoreUnit, 'nc-v6', { ...candidate, contracts });
  const operator = store.addRecord(operatorUnit, 'rop-v6', operatorCandidate(tableRef, undefined, undefined, nameCore));
  const entry = buildEntry(resolveRecords({ ...request, nameCore, operator }, store), live, meta) as Json;
  assert.equal(entry.addPasskeySIPAImplementation, '0x0000000000000000000000000000000000000000');
  assert.equal(entry.userOpSIPAImplementation, undefined);
});

test('a bridge entry stops at its bridges, and a channel adds only the channel fields', () => {
  const { store, request } = fixture();
  const records = resolveRecords(bridgeRequest(request), store);
  const bridge = buildEntry(records, live, meta) as Json;
  assert.equal(bridge.deploymentType, 'oxide-bridge');
  assert.equal(Object.keys(bridge).at(-1), 'bridges');
  assert.equal(((bridge.bridges as Json[])[0] as Json).key, undefined);
  // A bridge entry carries what a root that reuses its Portal needs.
  assert.equal(((bridge.bridges as Json[])[0] as Json).portalCodeHash, records.bridges[0]!.bridge.portalDeployment.codeHash);
  assert.equal(((bridge.bridges as Json[])[0] as Json).underlyingCodeHash, seed.underlyingCodeHash);
  assert.equal(bridge.portalOwner, records.bridgeFactory.owner);
  assert.equal(bridge.operationExecutor, undefined);
  const withChannel = buildEntry(resolveRecords(bridgeRequest(request, request.channel), store), live, meta) as Json;
  assert.equal(Object.keys(withChannel).at(-1), 'withdrawalProtocol');
  assert.equal(withChannel.operationExecutor, hex('B', 40));
  assert.equal(withChannel.nameRegistry, undefined);
});

test('a schema 4 entry reads as one bridge', () => {
  const upgraded = upgradeEntry({ deploymentId: 'dep-v1', portal, token: hex('5', 40), rollupVersion: '7' });
  assert.deepEqual(upgraded, { deploymentId: 'dep-v1', rollupVersion: '7', bridges: [{ token: hex('5', 40), portal }] });
  assert.equal(upgradeEntry(upgraded), upgraded);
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
    'brg-dai-v7',
    { ...superseded.bridge, proverSubsidy: hex('D', 40) },
    { previous: superseded.bridgeRef },
  );
  assert.throws(
    () => resolveRecords(superseded.request, superseded.store),
    /bridge brg-dai-v7 reference is not its current revision/,
  );

  // A channel serves one L2: one on another rollup cannot serve this bridge, with or without the app units.
  const elsewhere = fixture();
  const otherPair = addChannel(elsewhere.store, 'chn-v2', { rollupVersion: '7', rollup: hex('3', 40) });
  assert.throws(
    () => resolveRecords(bridgeRequest(elsewhere.request, otherPair), elsewhere.store),
    /channel is on another L2 than bridge brg-dai-v7/,
  );
  assert.throws(
    () => resolveRecords({ ...elsewhere.request, channel: otherPair }, elsewhere.store),
    /channel is on another L2 than bridge brg-dai-v7/,
  );

  // The operator watches one channel; an app entry must name that one.
  const otherChannel = fixture();
  const sameL2 = addChannel(otherChannel.store, 'chn-v2');
  assert.throws(
    () => resolveRecords({ ...otherChannel.request, channel: sameL2 }, otherChannel.store),
    /operator watches another channel than the entry/,
  );

  const offChain = fixture();
  const offChainBridge = offChain.store.add(unitDirectory('bridge', 'brg-dai-v7'), {
    ...offChain.store.read(offChain.bridgeRef.path),
    l1ChainId: 1,
  });
  offChain.store.setCurrent(unitDirectory('bridge', 'brg-dai-v7'), offChainBridge);
  assert.throws(
    () => resolveRecords({ ...offChain.request, bridges: [{ key: 'dai', ref: offChainBridge }] }, offChain.store),
    /bridge receipt was deployed on another chain than its environment/,
  );

  // The operator configured its watcher from one exact name-core revision.
  const movedCore = fixture();
  const revisedCore = movedCore.store.addRecord(
    nameCoreUnit,
    'nc-v7',
    movedCore.nameCoreCandidate({ seed: { ...fees, registrationFee: '30' } }),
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
    strayEntry.operatorCandidate(strayEntry.tableRef, hex('3', 40)),
    { previous: strayEntry.operatorRef },
  );
  assert.throws(
    () => resolveRecords({ ...strayEntry.request, operator: strayOperator }, strayEntry.store),
    /operator entry points at another table/,
  );

  // The deployment's bridges are the table's rows.
  const extra = fixture();
  const susds = otherBridge(extra.store, 'brg-susds-v7', susdsPortal, susdsToken);
  assert.throws(
    () => resolveRecords({ ...extra.request, bridges: [...extra.request.bridges, { key: 'susds', ref: susds.ref }] }, extra.store),
    /are not the forwarding-table rows/,
  );
});

test('a second token joins an app deployment as a revision under the same ID', () => {
  const f = fixture();
  const { store } = f;
  const first = resolveRecords(f.request, store);
  publishEntry(store, planEntry(store, first, buildEntry(first, live, meta)));
  const susds = otherBridge(store, 'brg-susds-v7', susdsPortal, susdsToken);
  const rows = {
    dai: { ref: f.bridgeRef, id: 'brg-dai-v7' },
    susds: { ref: susds.ref, id: 'brg-susds-v7', portal: susdsPortal, token: susdsToken },
  };
  const grownTable = store.addRecord(forwardingTableUnit, 'ftb-v7', f.tableCandidate(rows), { previous: f.tableRef });
  // Name-core follows the table to deploy the new row's subsidy, and the operator follows both.
  const core = store.addRecord(
    nameCoreUnit,
    'nc-v7',
    f.nameCoreCandidate({ depositSubsidies: { dai: hex('0', 39) + 'a', susds: hex('0', 39) + 'b' } }, grownTable),
    { previous: f.nameCoreRef },
  );
  const operator = store.addRecord(operatorUnit, 'rop-v7', f.operatorCandidate(grownTable, tableAddress, f.channelRef, core), {
    previous: f.operatorRef,
  });
  const request = {
    ...f.request,
    bridges: [...f.request.bridges, { key: 'susds', ref: susds.ref }],
    nameCore: core,
    forwardingTable: grownTable,
    operator,
  };
  const records = resolveRecords(request, store);
  const plan = planEntry(store, records, buildEntry(records, live, later));
  assert.equal(plan.changed, true);
  const grown = publishEntry(store, plan);
  assert.deepEqual(
    grown.record.entry.bridges.map(item => [item.key, item.portal]),
    [
      ['dai', portal],
      ['susds', susdsPortal],
    ],
  );
  assert.deepEqual(Object.keys(grown.record.requires).filter(role => role.startsWith('bridge')), ['bridge:dai', 'bridge:susds']);
  // A bridge cannot leave the deployment again.
  assert.throws(
    () => planEntry(store, first, buildEntry(first, live, later)),
    /brg-susds-v7 is fixed for dep-v7 as bridge:susds; a new bridge for it needs a new deployment ID/,
  );
});

test('a new bridge for a row needs a new table, which moves name-core and the operator, and a new deployment ID', () => {
  const f = fixture();
  const { store } = f;
  const first = resolveRecords(f.request, store);
  publishEntry(store, planEntry(store, first, buildEntry(first, live, meta)));
  const otherPortal = hex('E', 40);
  const next = otherBridge(store, 'brg-dai-v8', otherPortal);
  const nextHost = store.add('deployments/host/enc-008-abc', hostRelease('enc-008-abc'));
  const nextFleet = store.addRecord(fleetUnit, 'flt-v8', { ...f.fleetCandidate('https://flt-v8.example'), host: nextHost });
  // Until the table lists the new bridge, the old revisions do not compose with it.
  const moved = { ...f.request, deploymentId: 'dep-v8', bridges: [{ key: 'dai', ref: next.ref }], fleet: nextFleet };
  assert.throws(() => resolveRecords(moved, store), /row dai serves another bridge than brg-dai-v8/);
  // The table is append-only, so the row cannot move; the new bridge needs a new table.
  const otherTable = hex('7', 39) + 'b';
  const movedTable = store.addRecord(
    forwardingTableUnit,
    'ftb-v8',
    f.tableCandidate({ dai: { ref: next.ref, id: 'brg-dai-v8', portal: otherPortal } }, { table: otherTable }),
  );
  assert.throws(
    () => resolveRecords({ ...moved, forwardingTable: movedTable }, store),
    /name-core serves another forwarding-table revision/,
  );
  const core = store.addRecord(nameCoreUnit, 'nc-v7', f.nameCoreCandidate({ forwardingTable: otherTable }, movedTable), {
    previous: f.nameCoreRef,
  });
  assert.throws(
    () => resolveRecords({ ...moved, nameCore: core, forwardingTable: movedTable }, store),
    /operator serves another name-core revision/,
  );
  const operator = store.addRecord(operatorUnit, 'rop-v7', f.operatorCandidate(movedTable, otherTable, f.channelRef, core), {
    previous: f.operatorRef,
  });
  const records = resolveRecords({ ...moved, nameCore: core, forwardingTable: movedTable, operator }, store);
  const entry = buildEntry(records, live, meta);
  assert.equal(entry.bridges[0]!.portal, otherPortal);
  assert.equal((entry as Json).forwardingTable, otherTable);
  assert.equal(publishEntry(store, planEntry(store, records, entry)).published, true);
  // The earlier deployment ID keeps its bridge.
  const reused = { ...records, request: { ...records.request, deploymentId: 'dep-v7' } };
  assert.throws(
    () => planEntry(store, reused, buildEntry(reused, live, later)),
    /brg-dai-v7 is fixed for dep-v7 as bridge:dai/,
  );
});

// Smoke evidence whose deposit step ran, or was skipped because no relayer served the Portal.
function smokeEvidence(f: ReturnType<typeof fixture>, status: 'passed' | 'skipped') {
  return {
    accounts: f.accountsRef,
    nameCore: f.nameCoreRef,
    forwardingTable: f.tableRef,
    operator: f.operatorRef,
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
    { ...f.operatorCandidate(f.tableRef), runtime: { public_url: 'https://rop-v7.example/v2' } },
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

test('a deposit skipped for want of a SIPA broadcaster is not rerun when a relayer serves the Portal', () => {
  const f = fixture();
  const records = resolveRecords(f.request, f.store);
  const skipped = { ...smokeEvidence(f, 'skipped'), fundedDeposit: { status: 'skipped', reason: noSipaBroadcasterReason } };
  assert.deepEqual(smokeWarnings(skipped), [skippedDepositWarning]);
  const warned = { ...live, warnings: [skippedDepositWarning] };
  publishEntry(f.store, planEntry(f.store, records, buildEntry(records, warned, meta), skipped));
  assert.equal(smokeRequired(f.store, records), false);
  assert.equal(smokeRequired(f.store, records, { ref: f.bridgeRef, inSnapshot: false }), false);
});

test('a names smoke skipped without the domain owner key warns until a deposit-path unit moves', async () => {
  const f = fixture();
  const records = resolveRecords(f.request, f.store);
  const reason = { status: 'skipped', reason: 'no-domain-owner-key' };
  const skipped = { ...smokeEvidence(f, 'skipped'), names: reason, fundedDeposit: reason };
  assert.equal(namesSkipped(skipped), true);
  assert.equal(namesSkipped(smokeEvidence(f, 'passed')), false);
  assert.deepEqual(smokeWarnings(skipped), [skippedNamesWarning]);
  assert.throws(() => namesSkipped({ ...skipped, names: { status: 'passed' } }), /names status must be skipped/);
  assert.throws(() => namesSkipped({ ...skipped, names: { status: 'skipped' } }), /skipped names reason/);
  // The evidence is checked against the units only; it has no name, proof or deposit to check on chain.
  await verifySmokeEvidence(records, skipped, 'http://unused.invalid');
  await assert.rejects(
    verifySmokeEvidence(records, { ...skipped, fundedDeposit: { status: 'passed' } }, 'http://unused.invalid'),
    /cannot have funded a deposit/,
  );

  const warned = { ...live, warnings: [skippedNamesWarning] };
  const first = publishEntry(f.store, planEntry(f.store, records, buildEntry(records, warned, meta), skipped));
  assert.deepEqual(first.record.entry.warnings, [skippedNamesWarning]);
  // A serving relayer cannot help it, so the skip is reused until a deposit-path unit moves.
  assert.equal(smokeRequired(f.store, records), false);
  assert.equal(smokeRequired(f.store, records, { ref: f.bridgeRef, inSnapshot: false }), false);
});

test('a bridge periphery revision composes with the same fleet, host, channel and name units', () => {
  const { store, request, bridge, bridgeRef } = fixture();
  const executor = hex('9', 39) + '1';
  const revisionRef = store.addRecord(
    bridgeUnit,
    'brg-dai-v7',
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
  // The table names the bridge by identity, so the revision serves the same row.
  const records = resolveRecords({ ...request, bridges: [{ key: 'dai', ref: revisionRef }] }, store);
  const entry = buildEntry(records, live, meta);
  assert.equal(entry.bridges[0]!.plainWithdrawalExecutor, executor);
  assert.equal(entry.bridges[0]!.portal, portal);
  assert.equal('stablecoinWithdrawalExecutor' in entry.bridges[0]!, false, 'the revision has no stablecoin executor');

  // A revision that deploys the stablecoin withdrawal executor adds it and its subsidy next to the default executor.
  const stablecoin = hex('9', 39) + '2';
  const stablecoinSubsidy = hex('9', 39) + '3';
  const stablecoinProof = { blockNumber: '1', transactionHash: hex('8', 64), blockHash: hex('9', 64) };
  const withStablecoin = store.addRecord(
    bridgeUnit,
    'brg-dai-v7',
    {
      ...bridge,
      sourceCommit: 'c'.repeat(40),
      stablecoinWithdrawalExecutor: stablecoin,
      stablecoinWithdrawalSubsidy: stablecoinSubsidy,
      peripheryDeployment: {
        ...(bridge.peripheryDeployment as Json),
        stablecoinWithdrawalExecutor: { ...stablecoinProof, codeHash: hex('d', 64) },
        stablecoinWithdrawalSubsidy: { ...stablecoinProof, codeHash: hex('3', 64) },
      },
    },
    { previous: revisionRef },
  );
  const both = buildEntry(
    resolveRecords({ ...request, bridges: [{ key: 'dai', ref: withStablecoin }] }, store),
    live,
    meta,
  ).bridges[0]!;
  assert.equal(both.plainWithdrawalExecutor, bridge.plainWithdrawalExecutor);
  assert.equal(both.stablecoinWithdrawalExecutor, stablecoin);
  assert.equal(both.stablecoinWithdrawalSubsidy, stablecoinSubsidy);

  const otherPortal = hex('E', 40);
  const moved = store.addRecord(bridgeUnit, 'brg-dai-v7', {
    ...bridge,
    portal: otherPortal,
    l2Deployment: {
      ...(bridge.l2Deployment as Json),
      immutables: { ...((bridge.l2Deployment as Json).immutables as Json), portal: otherPortal },
    },
  });
  assert.throws(
    () => resolveRecords({ ...request, bridges: [{ key: 'dai', ref: moved }] }, store),
    /row dai serves another bridge than brg-dai-v7/,
  );
});

test('the bridges and the fleet must be on one bridge factory, with its PCR0', () => {
  // A fleet of another bridge factory does not serve the bridge, even with the same PCR0.
  const otherFactory = fixture();
  const factory = addBridgeFactory(otherFactory.store, 'bfc-v2', otherFactory.hostRef, { teeRegistry: hex('3', 40) });
  const foreign = otherFactory.store.addRecord(fleetUnit, 'flt-v7', {
    ...otherFactory.fleetCandidate('https://flt-v7.example'),
    requires: { bridgeFactory: dependsOn(otherFactory.store, 'identity', factory.ref) },
  });
  assert.throws(
    () => resolveRecords({ ...otherFactory.request, fleet: foreign }, otherFactory.store),
    /fleet serves another bridge factory than the bridges/,
  );
  // Two bridges of a deployment share one bridge factory.
  const split = otherBridge(otherFactory.store, 'brg-susds-v7', susdsPortal, susdsToken);
  const splitOther = otherFactory.store.addRecord(bridgeUnit, 'brg-susds-v7', {
    ...split.candidate,
    requires: { bridgeFactory: dependsOn(otherFactory.store, 'identity', factory.ref) },
  });
  assert.throws(
    () =>
      resolveRecords(
        { ...otherFactory.request, bridges: [...otherFactory.request.bridges, { key: 'susds', ref: splitOther }] },
        otherFactory.store,
      ),
    /bridge brg-susds-v7 is on another bridge factory than brg-dai-v7/,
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
  assert.deepEqual(Object.keys(published.record.requires), [
    'bridge:dai',
    'fleet',
    'channel',
    'accounts',
    'nameCore',
    'forwardingTable',
    'operator',
  ]);
  assert.deepEqual(published.record.requires.channel?.ref, request.channel);
  assert.equal(published.record.requires.channel?.pin, 'exact');
  assert.equal(published.record.requires['bridge:dai']?.pin, 'exact');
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

  const fresh = { ...records, request: { ...records.request, deploymentId: 'dep-v27' } };
  assert.throws(
    () => planEntry(store, fresh, buildEntry(fresh, { ...live, warnings: ['portal-frozen:brg-dai-v7'] }, meta)),
    /a Portal is frozen/,
  );
  assert.ok(planEntry(store, records, buildEntry(records, { ...live, warnings: ['portal-frozen:brg-dai-v7'] }, later)).changed);
});

test('a prepared entry cannot overwrite a newer catalog revision', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  const entry = buildEntry(records, live, meta);
  const first = planEntry(store, records, entry);
  publishEntry(store, first);
  assert.throws(() => publishEntry(store, first), /moved since preparation/);

  const prepared = planEntry(store, records, { ...entry, warnings: ['rollup-not-canonical'] });
  const newer = publishEntry(
    store,
    planEntry(store, records, { ...entry, updatedAt: later.updatedAt, warnings: ['newer'] }),
  );
  const keys = store.keys();
  assert.throws(() => publishEntry(store, prepared), /moved since preparation/);
  assert.deepEqual(readCurrent(store, entryUnit, request.deploymentId)?.ref, newer.ref);
  assert.deepEqual(store.keys(), keys);
});

test('recomposition keeps ENS metadata added after deployment', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  const entry = buildEntry(records, live, meta);
  assert.ok(isApp(entry));
  publishEntry(store, planEntry(store, records, entry));
  const ens = { ensDomain: 'oxidepoc.eth', ensNode: hex('a', 64) };
  const amended = publishEntry(store, planEntry(store, records, { ...entry, ...ens }));
  assert.equal(amended.published, true);
  assert.equal(planEntry(store, records, buildEntry(records, live, later)).changed, false);

  const revised = publishEntry(
    store,
    planEntry(store, records, buildEntry(records, { warnings: ['rollup-not-canonical'] }, later)),
  );
  assert.equal(revised.published, true);
  assert.deepEqual(revised.record.previous, amended.ref);
  assert.ok(isApp(revised.record.entry));
  assert.equal(revised.record.entry.ensDomain, ens.ensDomain);
  assert.equal(revised.record.entry.ensNode, ens.ensNode);
});

test('a bridge entry can gain or change a channel, but never lose it or become an app', () => {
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
  // Another channel is a new revision: the bridge, and so its Portal, stays.
  const other = addChannel(store, 'chn-v2');
  const swapped = resolveRecords(bridgeRequest(request, other), store);
  const moved = publishEntry(store, planEntry(store, swapped, buildEntry(swapped, live, later)));
  assert.equal(moved.published, true);
  assert.deepEqual(moved.record.previous, gained.ref);
  assert.deepEqual(moved.record.requires.channel?.ref, other);
  assert.equal(moved.record.anchorSha256, first.record.anchorSha256);
  // An app stays on its forwarding table, so a bridge deployment does not become one.
  const full = resolveRecords(request, store);
  assert.throws(
    () => planEntry(store, full, buildEntry(full, live, later)),
    /brg-dai-v7 is fixed for dep-v7 as bridge; a new bridge for it needs a new deployment ID/,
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

test('a bridge deployment ID stays on its bridge, and several IDs can share one bridge and one channel', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  publishEntry(store, planEntry(store, records, buildEntry(records, live, meta)));
  const second = resolveRecords({ ...bridgeRequest(request, request.channel), deploymentId: 'dep-v17' }, store);
  const shared = publishEntry(store, planEntry(store, second, buildEntry(second, live, meta)));
  assert.equal(shared.published, true);
  assert.deepEqual(shared.record.requires.channel?.ref, request.channel);

  const other = addBridge(store, 'brg-v8');
  const moved = {
    ...second,
    bridges: [{ ...second.bridges[0]!, ref: other.ref, bridge: readBridge(store, other.ref) }],
    request: { ...second.request, bridges: [{ key: null, ref: other.ref }] },
  };
  assert.throws(
    () => planEntry(store, moved, buildEntry(moved, live, later)),
    /brg-dai-v7 is fixed for dep-v17 as bridge; a new bridge for it needs a new deployment ID/,
  );
});

// The request of an app whose Portals stay, on a new forwarding table and a new channel, with the name-core and
// operator revisions that follow them.
function movedTableRequest(f: ReturnType<typeof fixture>): ComposeRequest {
  const { store } = f;
  const otherTable = hex('7', 39) + 'b';
  const table = store.addRecord(
    forwardingTableUnit,
    'ftb-v8',
    f.tableCandidate({ dai: { ref: f.bridgeRef, id: 'brg-dai-v7' } }, { table: otherTable }),
  );
  const nameCore = store.addRecord(nameCoreUnit, 'nc-v7', f.nameCoreCandidate({ forwardingTable: otherTable }, table), {
    previous: f.nameCoreRef,
  });
  const channel = addChannel(store, 'chn-v2');
  const operator = store.addRecord(operatorUnit, 'rop-v7', f.operatorCandidate(table, otherTable, channel, nameCore), {
    previous: f.operatorRef,
  });
  return { ...f.request, forwardingTable: table, nameCore, operator, channel };
}

test('an app deployment ID stays on its accounts, so a new forwarding table or channel is a revision', () => {
  const f = fixture();
  const { store } = f;
  const first = resolveRecords(f.request, store);
  const published = publishEntry(store, planEntry(store, first, buildEntry(first, live, meta)));

  const records = resolveRecords(movedTableRequest(f), store);
  const plan = planEntry(store, records, buildEntry(records, live, later));
  assert.equal(plan.changed, true);
  const moved = publishEntry(store, plan);
  assert.equal(moved.published, true);
  assert.deepEqual(moved.record.previous, published.ref);
  assert.equal(moved.record.anchorSha256, published.record.anchorSha256);
  assert.equal((moved.record.entry as Json).forwardingTable, hex('7', 39) + 'b');
  assert.deepEqual(
    moved.record.entry.bridges.map(item => item.portal),
    published.record.entry.bridges.map(item => item.portal),
  );
});

function composition(t: TestContext, failAt?: string) {
  const f = fixture();
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-compose-'));
  const variables = ['ETH_RPC_URL', 'EXPECTED_ENTRY_PLAN_SHA256'] as const;
  const previous = variables.map(name => process.env[name]);
  t.after(() => {
    variables.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
    rmSync(directory, { recursive: true, force: true });
  });
  process.env.ETH_RPC_URL = 'http://unused.invalid';
  delete process.env.EXPECTED_ENTRY_PLAN_SHA256;
  const json = (name: string, value: unknown) => {
    const file = path.join(directory, `${name}.json`);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const args = ['publish', f.request.deploymentId, 'oxide-app', path.join(directory, 'out'), 'test-bucket'];
  for (const [flag, value] of Object.entries({
    bridges: { dai: f.bridgeRef },
    fleet: f.fleetRef,
    channel: f.channelRef,
    accounts: f.accountsRef,
    'name-core': f.nameCoreRef,
    'forwarding-table': f.tableRef,
    operator: f.operatorRef,
  }))
    args.push(`--${flag}`, json(flag, value));
  const evidence = smokeEvidence(f, 'passed');
  const events: string[] = [];
  const checks: { smoke: Json | undefined; needsSmoke: boolean }[] = [];
  let initial: Ref | undefined;
  const checkpoint = (name: string) => {
    events.push(name);
    assert.deepEqual(readCurrent(f.store, entryUnit, f.request.deploymentId)?.ref, initial);
    if (failAt === name) throw new Error(`${name} failed`);
  };
  const operations: NonNullable<Parameters<typeof composeDeployment>[1]> = {
    cleanCommit: () => meta.gitSha,
    s3Store: () => f.store,
    liveChecks: async (_records, store, smoke, needsSmoke = false) => {
      assert.equal(store, f.store);
      checks.push({ smoke, needsSmoke });
      checkpoint('live');
      return { warnings: [] };
    },
    run: (command, commandArgs, options) => {
      checkpoint('smoke');
      assert.equal(command, 'bash');
      assert.equal(commandArgs[0], path.join(root, 'deployer/bash/composer/run_smoke.sh'));
      assert.deepEqual(commandArgs.slice(1, 3), ['test-bucket', 'dev']);
      assert.equal(commandArgs.at(-1), directory);
      assert.equal(options?.inherit, true);
      json('smoke-evidence', evidence);
      return { pid: 0, output: [], stdout: '', stderr: '', status: 0, signal: null };
    },
    verifySmokeEvidence: async (_records, smoke, rpc) => {
      checkpoint('verify');
      assert.deepEqual(smoke, evidence);
      assert.equal(rpc, process.env.ETH_RPC_URL);
    },
    liveSmoke: async (_records, rpc, smoke) => {
      checkpoint('replay');
      assert.deepEqual(smoke, evidence);
      assert.equal(rpc, process.env.ETH_RPC_URL);
    },
  };
  return {
    ...f,
    directory,
    args,
    evidence,
    events,
    checks,
    fresh: () => ['--run-smoke', directory],
    supplied: () => ['--smoke', json('supplied-evidence', evidence)],
    compose: (flags: string[]) => composeDeployment([...args, ...flags], operations),
    current: () => readCurrent(f.store, entryUnit, f.request.deploymentId),
    cache: () => {
      const records = resolveRecords(f.request, f.store);
      initial = publishEntry(f.store, planEntry(f.store, records, buildEntry(records, live, meta), evidence)).ref;
      return initial;
    },
  };
}

test('composition runs fresh smoke and verifies its evidence before publishing, with one live pass', async t => {
  const c = composition(t);
  await c.compose(c.fresh());
  assert.deepEqual(c.events, ['live', 'smoke', 'verify', 'replay']);
  assert.deepEqual(c.checks, [{ smoke: undefined, needsSmoke: true }]);
  assert.deepEqual(c.current()!.record.smoke, c.evidence);
  const published = JSON.parse(readFileSync(path.join(c.directory, 'out/entry-ref.json'), 'utf8'));
  assert.deepEqual(published, c.current()!.ref);
});

for (const stage of ['live', 'smoke', 'verify', 'replay']) {
  test(`composition does not publish when ${stage} fails`, async t => {
    const c = composition(t, stage);
    await assert.rejects(c.compose(c.fresh()), new RegExp(`${stage} failed`));
    assert.equal(c.current(), undefined);
    const stages = ['live', 'smoke', 'verify', 'replay'];
    assert.deepEqual(c.events, stages.slice(0, stages.indexOf(stage) + 1));
    assert.deepEqual(c.store.list('deployments/entry/'), []);
  });
}

test('composition passes supplied evidence through live checks without running fresh smoke', async t => {
  const c = composition(t);
  await c.compose(c.supplied());
  assert.deepEqual(c.events, ['live']);
  assert.deepEqual(c.checks, [{ smoke: c.evidence, needsSmoke: true }]);
  assert.deepEqual(c.current()!.record.smoke, c.evidence);
});

test('composition cannot publish supplied evidence rejected by live checks', async t => {
  const c = composition(t, 'live');
  await assert.rejects(c.compose(c.supplied()), /live failed/);
  assert.equal(c.current(), undefined);
  assert.deepEqual(c.events, ['live']);
});

test('composition reuses cached evidence without rerunning smoke or moving the entry', async t => {
  const c = composition(t);
  const previous = c.cache();
  await c.compose(c.fresh());
  assert.deepEqual(c.events, ['live']);
  assert.deepEqual(c.checks, [{ smoke: undefined, needsSmoke: false }]);
  assert.deepEqual(c.current()!.ref, previous);
  assert.deepEqual(c.current()!.record.smoke, c.evidence);
});
