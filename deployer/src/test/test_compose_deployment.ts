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
  entryPlanSha256,
  entryUnit,
  parseRequest,
  planEntry,
  publishEntry,
  resolveRecords,
  upgradeEntry,
} from '../composer/compose_deployment.js';
import { anchorSha256, readCurrent, unitDirectory } from '../lib/unit_record.js';
import { fleetUnit } from '../tee/fleet_record.js';
import {
  addBridge,
  addBridgeFactory,
  dependsOn,
  gadgetBridgeFields,
  gadgetSeedFields,
  hex,
  hostRelease,
  limitedBridge,
  memoryStore,
  portal,
  seed,
  testBridgeFactory,
  verifiedFactory,
} from './fixtures.js';

type Json = Record<string, unknown>;
type Ref = { path: string; sha256: string };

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

// A bridge deployment of two keyed bridges in an in-memory catalog: every unit's current revision, linked by its
// dependencies.
function fixture() {
  const store = memoryStore();
  const { ref: bridgeRef, candidate: bridge } = addBridge(store, 'brg-dai-v7');
  const { ref: susdsRef } = otherBridge(store, 'brg-susds-v7', susdsPortal, susdsToken);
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
  const request: ComposeRequest = {
    deploymentId: 'dep-v7',
    deploymentType: 'oxide-bridge',
    bridges: [
      { key: 'dai', ref: bridgeRef },
      { key: 'susds', ref: susdsRef },
    ],
    fleet: fleetRef,
  };
  return { store, request, bridge, bridgeRef, susdsRef, factoryRef, hostRef, fleetRef, fleetCandidate };
}

const live = { warnings: [] };
const meta = { gitSha: 'a'.repeat(40), deployedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };
const later = { gitSha: 'b'.repeat(40), deployedAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z' };

test('the request must name a deployment ID, a fleet and one bridge or the bridges of its keys', () => {
  const ref = (component: string, id: string) => ({
    path: `oxide-poc/dev/deployments/${component}/${id}/${'a'.repeat(64)}.json`,
    sha256: 'a'.repeat(64),
  });
  const bridge = ref('bridge', 'brg-v7');
  const fleet = ref('fleet', 'flt-v7');
  const bridges = { susds: ref('bridge', 'brg-susds-v7'), dai: bridge };
  const parse = (type: string, refs: Json, id = 'dep-v7') => parseRequest(id, type, refs as never, 'dev');
  assert.equal(parse('oxide-bridge', { bridge, fleet }).deploymentId, 'dep-v7');
  assert.deepEqual(parse('oxide-bridge', { bridge, fleet }).bridges, [{ key: null, ref: bridge }]);
  // The bridges of a root are listed in key order.
  assert.deepEqual(
    parse('oxide-bridge', { bridges, fleet }).bridges.map(item => item.key),
    ['dai', 'susds'],
  );
  assert.throws(() => parse('oxide-bridge', { bridge, bridges, fleet }), /oxide-bridge takes one bridge or the bridges/);
  assert.throws(() => parse('oxide-bridge', { fleet }), /oxide-bridge takes one bridge or the bridges/);
  assert.throws(() => parse('oxide-bridge', { bridges: {}, fleet }), /at least one bridge/);
  assert.throws(() => parse('oxide-bridge', { bridges: { DAI: bridge }, fleet }), /invalid bridge key: DAI/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet: ref('channel', 'chn-v1') }), /wrong component/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet: ref('fleet', 'flt-v7/plans') }), /not a fleet revision/);
  // Oxide composes no app deployment.
  assert.throws(() => parse('oxide-app', { bridges, fleet }), /unknown deployment type: oxide-app/);
  assert.equal(parse('oxide-bridge', { bridge, fleet }, 'sky-v7').deploymentId, 'sky-v7');
  assert.throws(() => parse('oxide-bridge', { bridge, fleet }, 'brg-v7'), /unit IDs must be distinct/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet: ref('fleet', 'brg-v7') }), /unit IDs must be distinct/);
  assert.throws(() => parse('oxide-bridge', { bridge, fleet }, 'dep_prod_007'), /lowercase DNS label/);
});

test('a bridge entry has the ordered public field list, with its keyed bridges and no gadget', () => {
  const { store, request, bridge } = fixture();
  const records = resolveRecords(request, store);
  const entry = buildEntry(records, live, meta) as unknown as Json;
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
  ]);
  assert.equal(entry.deploymentType, 'oxide-bridge');
  assert.equal(entry.portalOwner, records.bridgeFactory.owner);
  assert.equal(entry.enclaveUrl, 'https://flt-v7.example/rpc');
  const bridges = entry.bridges as Json[];
  assert.deepEqual(
    bridges.map(item => item.key),
    ['dai', 'susds'],
  );
  assert.deepEqual(bridges[0], {
    key: 'dai',
    bridgeId: 'brg-dai-v7',
    deployedAtBlock: '1',
    token: seed.underlyingAddress,
    underlying: seed.underlyingAddress,
    underlyingCodeHash: seed.underlyingCodeHash,
    portal,
    portalCodeHash: records.bridges[0]!.bridge.portalDeployment.codeHash,
    l2Token: bridge.token,
    l2TokenImmutables: (bridge.l2Deployment as Json).immutables,
    firstProverProofSubmitter: bridge.firstProverProofSubmitter,
    frozenNotesRefundVerifier: bridge.frozenNotesRefundVerifier,
    frozenDepositsRefundVerifier: bridge.frozenDepositsRefundVerifier,
    unprocessedDepositRefundVerifier: bridge.unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256: bridge.frozenNotesRefundVkSha256,
    frozenDepositsRefundVkSha256: bridge.frozenDepositsRefundVkSha256,
    unprocessedDepositRefundVkSha256: bridge.unprocessedDepositRefundVkSha256,
  });
  // One unkeyed bridge has no key.
  const single = buildEntry(
    resolveRecords({ ...request, bridges: [{ key: null, ref: request.bridges[0]!.ref }] }, store),
    live,
    meta,
  );
  assert.equal(single.bridges[0]!.key, undefined);
});

test('an entry gives each bridge with a deposit limit the tiers that have a limit at its Portal, and only to it', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  // Provider 1 has another contract. Tier 1 names its policy 0, and tier 2 names policy 1 of provider 0.
  const recorded = verifiedFactory.record.verification;
  const [provider] = recorded.providers;
  const other = { ...provider!, credentials: { ...provider!.credentials, address: hex('e', 64) } };
  const verification = {
    ...recorded,
    providers: [{ ...provider!, policies: [provider!.policies[0]!, provider!.policies[0]!], policyIds: ['11', '12'] }, other],
    tiers: [...recorded.tiers, { provider: 1, policy: 0 }, { provider: 0, policy: 1 }],
  };
  const factory = { ...records.bridgeFactory, verification };
  // Both Portals name the DepositAuth of the bridge factory, and only dai has limits.
  const [dai, susds] = records.bridges;
  const entry = buildEntry(
    {
      ...records,
      bridges: [
        { ...dai!, factory, bridge: { ...dai!.bridge, ...limitedBridge, depositLimits: { '2': '3000', '1': '2000' } } },
        { ...susds!, factory, bridge: { ...susds!.bridge, depositAuth: limitedBridge.depositAuth } },
      ],
    },
    live,
    meta,
  );
  assert.deepEqual(entry.bridges[0]!.verification, {
    depositAuth: recorded.depositAuth.address,
    tiers: [
      { tier: 1, credentials: other.credentials.address, policyId: '11', depositLimit: '2000' },
      { tier: 2, credentials: provider!.credentials.address, policyId: '12', depositLimit: '3000' },
    ],
  });
  assert.equal('verification' in entry.bridges[1]!, false);
});

test('a bridge whose revision and seed are from before the split composes without its gadgets', () => {
  const { store, request, factoryRef } = fixture();
  const { candidate } = addBridge(store, 'brg-old-base');
  const seedRef = store.add('deployments/seeds/bridges/brg-old', { ...seed, ...gadgetSeedFields });
  const oldRef = store.addRecord(
    bridgeUnit,
    'brg-old',
    gadgetBridgeFields({
      ...candidate,
      workspace: 'dev__brg-old',
      seed: seedRef,
      portal: hex('5', 40),
      l2Deployment: {
        ...(candidate.l2Deployment as Json),
        immutables: { ...((candidate.l2Deployment as Json).immutables as Json), portal: hex('5', 40) },
      },
      requires: { bridgeFactory: dependsOn(store, 'identity', factoryRef) },
    }) as typeof candidate,
  );
  const records = resolveRecords({ ...request, bridges: [{ key: 'dai', ref: oldRef }] }, store);
  const fields = buildEntry(records, live, meta).bridges[0] as unknown as Json;
  for (const field of ['proverSubsidy', 'fpcFunder', 'plainWithdrawalExecutor', 'withdrawalSubsidy', 'stablecoinWithdrawalSubsidy'])
    assert.equal(field in fields, false, field);
  assert.equal(fields.firstProverProofSubmitter, candidate.firstProverProofSubmitter);
});

test('a schema 4 entry reads as one bridge', () => {
  const upgraded = upgradeEntry({ deploymentId: 'dep-v1', portal, token: hex('5', 40), rollupVersion: '7' });
  assert.deepEqual(upgraded, { deploymentId: 'dep-v1', rollupVersion: '7', bridges: [{ token: hex('5', 40), portal }] });
  assert.equal(upgradeEntry(upgraded), upgraded);
});

test('catalog checks reject records that do not form one deployment', () => {
  // A bridge reference must be the bridge's current revision.
  const stale = fixture();
  const newer = addBridge(stale.store, 'brg-dai-v7', { firstProverProofSubmitter: hex('5', 40) });
  assert.notDeepEqual(newer.ref, stale.bridgeRef);
  assert.throws(() => resolveRecords(stale.request, stale.store), /bridge brg-dai-v7 reference is not its current revision/);
  // The same bridge twice, or two bridges on one Portal, do not form one deployment.
  const twice = fixture();
  assert.throws(
    () =>
      resolveRecords(
        { ...twice.request, bridges: [{ key: 'dai', ref: twice.bridgeRef }, { key: 'usd', ref: twice.bridgeRef }] },
        twice.store,
      ),
    /a deployment names a bridge twice/,
  );
  const samePortal = fixture();
  const clone = otherBridge(samePortal.store, 'brg-clone-v7', portal);
  assert.throws(
    () =>
      resolveRecords(
        { ...samePortal.request, bridges: [{ key: 'dai', ref: samePortal.bridgeRef }, { key: 'clone', ref: clone.ref }] },
        samePortal.store,
      ),
    /two bridges of a deployment have the same Portal/,
  );
  // The fleet reference must be its current revision, and its images the ones it applied.
  const moved = fixture();
  moved.store.addRecord(fleetUnit, 'flt-v7', moved.fleetCandidate('https://flt-v7.example', { amiId: 'ami-0000ffff' }));
  assert.throws(() => resolveRecords(moved.request, moved.store), /fleet reference is not the fleet's current revision/);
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
  const split = otherBridge(otherFactory.store, 'brg-usdc-v7', hex('9', 40), hex('8', 40));
  const splitOther = otherFactory.store.addRecord(bridgeUnit, 'brg-usdc-v7', {
    ...split.candidate,
    requires: { bridgeFactory: dependsOn(otherFactory.store, 'identity', factory.ref) },
  });
  assert.throws(
    () =>
      resolveRecords(
        { ...otherFactory.request, bridges: [otherFactory.request.bridges[0]!, { key: 'usdc', ref: splitOther }] },
        otherFactory.store,
      ),
    /bridge brg-usdc-v7 is on another bridge factory than brg-dai-v7/,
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
  assert.deepEqual(Object.keys(published.record.requires), ['bridge:dai', 'bridge:susds', 'fleet']);
  assert.equal(published.record.requires['bridge:dai']?.pin, 'exact');
  assert.equal(published.record.requires.fleet?.pin, 'exact');

  assert.equal(planEntry(store, records, buildEntry(records, live, later)).changed, false);
  const warned = planEntry(store, records, buildEntry(records, { ...live, warnings: ['rollup-not-canonical'] }, later));
  assert.equal(warned.changed, true);
  const second = publishEntry(store, warned);
  assert.deepEqual(second.record.previous, published.ref);
  assert.equal(second.record.anchorSha256, published.record.anchorSha256);
  assert.equal(second.record.entry.deployedAt, meta.deployedAt);
  assert.equal(second.record.entry.updatedAt, later.updatedAt);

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

test('the plan digest ignores provenance but detects a changed warning', () => {
  const { store, request } = fixture();
  const entry = buildEntry(resolveRecords(request, store), live, meta);
  assert.equal(
    entryPlanSha256(entry),
    entryPlanSha256({ ...entry, gitSha: 'b'.repeat(40), deployedAt: later.deployedAt, updatedAt: later.updatedAt }),
  );
  assert.notEqual(entryPlanSha256(entry), entryPlanSha256({ ...entry, warnings: ['rollup-not-canonical'] }));
});

test('a deployment ID stays on its bridges: a bridge can join it, but not leave it or move under its key', () => {
  const { store, request } = fixture();
  const one = resolveRecords({ ...request, bridges: [request.bridges[0]!] }, store);
  const first = publishEntry(store, planEntry(store, one, buildEntry(one, live, meta)));
  // A second key joins as a revision of the same deployment.
  const both = resolveRecords(request, store);
  const joined = publishEntry(store, planEntry(store, both, buildEntry(both, live, later)));
  assert.deepEqual(joined.record.previous, first.ref);
  assert.equal(joined.record.entry.bridges.length, 2);
  // A deployment cannot drop a bridge or put another bridge under a key.
  assert.throws(
    () => planEntry(store, one, buildEntry(one, live, later)),
    /brg-susds-v7 is fixed for dep-v7 as bridge:susds; a new bridge for it needs a new deployment ID/,
  );
  const other = addBridge(store, 'brg-v8');
  const moved = {
    ...both,
    bridges: [{ ...both.bridges[0]!, ref: other.ref, bridge: readBridge(store, other.ref) }, both.bridges[1]!],
    request: { ...both.request, bridges: [{ key: 'dai', ref: other.ref }, both.request.bridges[1]!] },
  };
  assert.throws(
    () => planEntry(store, moved, buildEntry(moved, live, later)),
    /brg-dai-v7 is fixed for dep-v7 as bridge:dai; a new bridge for it needs a new deployment ID/,
  );
  // Several deployment IDs can share one bridge.
  const shared = { ...one, request: { ...one.request, deploymentId: 'dep-v17' } };
  assert.equal(publishEntry(store, planEntry(store, shared, buildEntry(shared, live, meta))).published, true);
});

test('the next composition of an app deployment from before the split is a bridge revision of it', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  // The catalog holds the app entries that Oxide composed before the split, anchored on their accounts. A record that
  // this code cannot write is stored as the earlier code wrote it.
  const accounts = {
    kind: 'accounts',
    id: 'acc-v6',
    anchorSha256: 'b'.repeat(64),
    pin: 'exact',
    ref: store.add(unitDirectory('accounts', 'acc-v6'), { kind: 'accounts', id: 'acc-v6' }),
  };
  const appRequires = {
    'bridge:dai': dependsOn(store, 'exact', request.bridges[0]!.ref),
    'bridge:susds': dependsOn(store, 'exact', request.bridges[1]!.ref),
    fleet: dependsOn(store, 'exact', request.fleet),
    accounts,
  };
  const appRecord = {
    kind: 'entry',
    id: 'dep-v6',
    environment: 'dev',
    stage: 'composed',
    anchorSha256: anchorSha256(entryUnit, {} as never, appRequires as never),
    previous: null,
    requires: appRequires,
    entry: {
      ...buildEntry(records, live, meta),
      deploymentId: 'dep-v6',
      deploymentType: 'oxide-app',
      withdrawalProtocol: 'l1-operation',
      operationExecutor: hex('e', 40),
    },
  };
  const appRef = store.add(unitDirectory('entry', 'dep-v6'), appRecord);
  store.setCurrent(unitDirectory('entry', 'dep-v6'), appRef);

  // A redeploy with the same ID and bridges revises the entry, as the app deploy did, and keeps its anchor.
  const app = { ...records, request: { ...records.request, deploymentId: 'dep-v6' } };
  const revision = publishEntry(store, planEntry(store, app, buildEntry(app, live, later)));
  assert.deepEqual(revision.record.previous, appRef);
  assert.equal(revision.record.anchorSha256, appRecord.anchorSha256);
  assert.deepEqual(Object.keys(revision.record.requires), ['bridge:dai', 'bridge:susds', 'fleet', 'accounts']);
  assert.equal(revision.record.entry.deploymentType, 'oxide-bridge');
  assert.equal((revision.record.entry as unknown as Json).withdrawalProtocol, undefined);
  assert.equal(revision.record.entry.deployedAt, meta.deployedAt);
  // A redeploy that changes nothing publishes nothing.
  assert.equal(planEntry(store, app, buildEntry(app, live, later)).changed, false);
  // Its bridges stay fixed under their keys.
  const one = resolveRecords({ ...request, deploymentId: 'dep-v6', bridges: [request.bridges[0]!] }, store);
  assert.throws(
    () => planEntry(store, one, buildEntry(one, live, later)),
    /brg-susds-v7 is fixed for dep-v6 as bridge:susds; a new bridge for it needs a new deployment ID/,
  );
});

function composition(t: TestContext, failAt?: string) {
  const f = fixture();
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-compose-'));
  const previous = process.env.EXPECTED_ENTRY_PLAN_SHA256;
  t.after(() => {
    if (previous === undefined) delete process.env.EXPECTED_ENTRY_PLAN_SHA256;
    else process.env.EXPECTED_ENTRY_PLAN_SHA256 = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  delete process.env.EXPECTED_ENTRY_PLAN_SHA256;
  const json = (name: string, value: unknown) => {
    const file = path.join(directory, `${name}.json`);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const out = path.join(directory, 'out');
  const args = (mode: string) => [
    mode,
    f.request.deploymentId,
    'oxide-bridge',
    out,
    'test-bucket',
    '--bridges',
    json('bridges', { dai: f.bridgeRef, susds: f.susdsRef }),
    '--fleet',
    json('fleet', f.fleetRef),
  ];
  const events: string[] = [];
  const operations: NonNullable<Parameters<typeof composeDeployment>[1]> = {
    cleanCommit: () => meta.gitSha,
    s3Store: () => f.store,
    liveChecks: async records => {
      events.push('live');
      assert.deepEqual(
        records.bridges.map(item => item.key),
        ['dai', 'susds'],
      );
      if (failAt === 'live') throw new Error('live failed');
      return { warnings: [] };
    },
  };
  return {
    ...f,
    out,
    events,
    compose: (mode: string) => composeDeployment(args(mode), operations),
    current: () => readCurrent(f.store, entryUnit, f.request.deploymentId),
  };
}

test('composition plans without publishing, then publishes once, with one live pass each', async t => {
  const c = composition(t);
  await c.compose('plan');
  assert.equal(c.current(), undefined);
  assert.equal(JSON.parse(readFileSync(path.join(c.out, 'entry.json'), 'utf8')).deploymentType, 'oxide-bridge');
  await c.compose('publish');
  assert.deepEqual(c.events, ['live', 'live']);
  const published = JSON.parse(readFileSync(path.join(c.out, 'entry-ref.json'), 'utf8'));
  assert.deepEqual(published, c.current()!.ref);
  await c.compose('publish');
  assert.deepEqual(c.current()!.ref, published, 'an unchanged entry publishes nothing');
});

test('composition does not publish when the live checks fail', async t => {
  const c = composition(t, 'live');
  await assert.rejects(c.compose('publish'), /live failed/);
  assert.equal(c.current(), undefined);
  assert.deepEqual(c.store.list('deployments/entry/'), []);
});
