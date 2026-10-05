import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import {
  type ComposeRequest,
  buildEntry,
  entryPlanSha256,
  parseRequest,
  planEntry,
  publishEntry,
  resolveRecords,
} from '../composer/compose_deployment.js';
import { unitDirectory } from '../lib/unit_record.js';
import { relayerUnit } from '../relayer/relayer.js';
import { nameStackUnit } from '../resolver/name_stack_record.js';
import { fleetUnit } from '../tee/fleet_record.js';
import { addBridge, addChannel, dependsOn, hex, hostRelease, memoryStore, portal, seed } from './fixtures.js';

type Json = Record<string, unknown>;
type Ref = { path: string; sha256: string };

const pin = { circuitSha256: 'c'.repeat(64), vkSha256: 'd'.repeat(64), verifierSha256: 'e'.repeat(64) };
const choices = {
  owner: portal,
  domainOwner: portal,
  initialBeneficiary: portal,
  depositFee: '1',
  registrationMin: '100',
  registrationFee: '20',
  registrationDepositFee: '10',
  metadataUpdateFee: '5',
};

// A full deployment in an in-memory catalog: every unit's current revision, linked by its dependencies.
function fixture(seedValue?: Json) {
  const store = memoryStore();
  const { ref: bridgeRef, candidate: bridge } = addBridge(store, 'brg-v7', {}, true, seedValue);
  const hostRef = store.add('deployments/host/enc-007-abc', hostRelease(store, 'enc-007-abc', bridgeRef));
  const image = (name: string) => `537528034684.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${'1'.repeat(64)}`;
  const registrarRef = store.add('deployments/service/registrar', { service: 'registrar', image: image('registrar') });
  const routerRef = store.add('deployments/service/router', { service: 'router', image: image('router') });
  const fleetCandidate = (routerUrl: string, values: Json = {}) => ({
    stage: 'ready',
    requires: { bridge: dependsOn(store, 'identity', bridgeRef) },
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
  const relayerRequires = (values: Partial<Record<'bridge' | 'fleet' | 'channel', Ref>> = {}) => ({
    bridge: dependsOn(store, 'exact', values.bridge ?? bridgeRef),
    fleet: dependsOn(store, 'identity', values.fleet ?? fleetRef),
    channel: dependsOn(store, 'identity', values.channel ?? channelRef),
  });
  const deployed = store.addRecord(
    relayerUnit,
    'rly-v7',
    {
      stage: 'deployed',
      requires: relayerRequires(),
      image: {},
      foundation: { aws_region: 'eu-west-2' },
      runtime: { portal_address: portal },
    },
    { current: false },
  );
  const relayerCandidate = (requires = relayerRequires(), values: Json = {}) => ({
    stage: 'verified',
    requires,
    deployed,
    signerAddress: hex('C', 40),
    image: {},
    foundation: { aws_region: 'eu-west-2' },
    runtime: { portal_address: portal },
    readiness: { submission: true },
    ...values,
  });
  const relayerRef = store.addRecord(relayerUnit, 'rly-v7', relayerCandidate(), { previous: deployed });
  const contracts = {
    portalAddress: portal,
    nameRegistryAddress: hex('D', 40),
    accountMetadataRegistryAddress: hex('E', 40),
    registrationControllerAddress: hex('F', 40),
    namePortalAddress: hex('0', 39) + '1',
    sipaFactoryAddress: hex('0', 39) + '2',
    depositSIPAAddress: hex('0', 39) + '3',
    registrationSIPAAddress: hex('0', 39) + '4',
    updateMetadataSIPAAddress: hex('0', 39) + '9',
    depositSubsidyAddress: hex('0', 39) + 'a',
    resolverAddress: hex('0', 39) + '5',
    resolverVerifierAddress: hex('0', 39) + '6',
    resolverTranscriptAddress: hex('0', 39) + '7',
    entryPointAddress: '0x4337084d9e255ff0702461cf8895ce9e3b5ff108',
  };
  const nameStackRequires = {
    bridge: dependsOn(store, 'identity', bridgeRef),
    channel: dependsOn(store, 'identity', channelRef),
  };
  const provisionedRef = store.addRecord(
    nameStackUnit,
    'ns-v7',
    {
      stage: 'provisioned',
      requires: nameStackRequires,
      contractChoices: choices,
      resolverPin: pin,
      contracts,
      accountFactoryPins: { factory: hex('0', 39) + '8' },
      runtime: { public_url: 'https://ns-v7.example/' },
    },
    { current: false },
  );
  const nameStackRef = store.addRecord(
    nameStackUnit,
    'ns-v7',
    {
      stage: 'activated',
      requires: { ...nameStackRequires, relayer: dependsOn(store, 'identity', relayerRef) },
      provisioned: provisionedRef,
      contractChoices: choices,
      resolverPin: pin,
      resolverOperator: choices.domainOwner,
    },
    { previous: provisionedRef },
  );
  const request: ComposeRequest = {
    deploymentId: 'dep-v7',
    deploymentType: 'oxide-full',
    bridge: bridgeRef,
    fleet: fleetRef,
    relayer: relayerRef,
    nameStack: nameStackRef,
  };
  return {
    store,
    request,
    bridge,
    channelRef,
    bridgeRef,
    fleetRef,
    relayerRef,
    provisionedRef,
    fleetCandidate,
    relayerRequires,
    relayerCandidate,
  };
}

const live = { portalOwner: hex('9', 40), warnings: [] };
const meta = { gitSha: 'a'.repeat(40), deployedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };
const later = { gitSha: 'b'.repeat(40), deployedAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z' };

test('the request must name a deployment ID and exactly the receipts its type requires', () => {
  const ref = (component: string, id: string) => ({
    path: `oxide-poc/dev/deployments/${component}/${id}/${'a'.repeat(64)}.json`,
    sha256: 'a'.repeat(64),
  });
  const [bridge, fleet, relayer] = [ref('bridge', 'brg-v7'), ref('fleet', 'flt-v7'), ref('relayer', 'rly-v7')];
  const parse = (type: string, refs: unknown[], id = 'dep-v7') => parseRequest(id, type, refs, 'dev');
  assert.equal(parse('oxide-bridge', [bridge, fleet]).deploymentId, 'dep-v7');
  assert.throws(() => parse('oxide-bridge', [bridge, fleet, relayer]), /takes exactly 2 receipt references/);
  assert.throws(() => parse('oxide-full', [bridge, fleet, relayer]), /takes exactly 4 receipt references/);
  assert.throws(() => parse('oxide-relayed', [bridge, relayer, fleet]), /wrong component/);
  assert.throws(() => parse('oxide-bridge', [bridge, ref('fleet', 'flt-v7/plans')]), /not a fleet revision/);
  assert.throws(() => parse('oxide-max', []), /unknown deployment type/);
  assert.equal(parse('oxide-bridge', [bridge, fleet], 'sky-v7').deploymentId, 'sky-v7');
  assert.throws(() => parse('oxide-bridge', [bridge, fleet], 'brg-v7'), /unit IDs must be distinct/);
  assert.throws(() => parse('oxide-bridge', [bridge, ref('fleet', 'brg-v7')]), /unit IDs must be distinct/);
  assert.equal(parse('oxide-bridge', [bridge, fleet], 'dep-prod-007').deploymentId, 'dep-prod-007');
  assert.throws(() => parse('oxide-bridge', [bridge, fleet], 'dep_prod_007'), /lowercase DNS label/);
});

test('a full entry has the ordered public field list', () => {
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
    'portalOwner',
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
    'relayerAddress',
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
  assert.equal(entry.withdrawalSubsidy, hex('0', 40));
  assert.equal(entry.pcr0, 'ab'.repeat(48));
  assert.equal(entry.enclaveUrl, 'https://flt-v7.example/rpc');
  assert.equal(entry.operationExecutor, hex('B', 40));
  assert.equal(entry.relayerAddress, hex('C', 40));
  assert.equal(entry.zkTranscriptLib, hex('0', 39) + '7');
  assert.equal(entry.resolverGatewayUrl, 'https://ns-v7.example/{sender}/{data}.json');
});

test('lower types stop at their own fields', () => {
  const { store, request } = fixture();
  const bridge = buildEntry(
    resolveRecords(
      { deploymentId: 'dep-v17', deploymentType: 'oxide-bridge', bridge: request.bridge, fleet: request.fleet },
      store,
    ),
    live,
    meta,
  ) as Json;
  assert.equal(Object.keys(bridge).at(-1), 'enclaveUrl');
  assert.equal(bridge.operationExecutor, undefined);
  const relayed = buildEntry(
    resolveRecords({ ...request, deploymentType: 'oxide-relayed', nameStack: undefined }, store),
    live,
    meta,
  ) as Json;
  assert.equal(Object.keys(relayed).at(-1), 'relayerAddress');
  assert.equal(relayed.nameRegistry, undefined);
});

test('a Sky bridge publishes the pinned DAI as its token and sUSDS as its underlying', () => {
  const pin = (digit: string) => ({ address: hex(digit, 40), codeHash: hex(digit, 64) });
  const { store, request } = fixture({
    ...seed,
    fpcFundingCut: '0',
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
  const entry = buildEntry(
    resolveRecords({ ...request, deploymentType: 'oxide-relayed', nameStack: undefined }, store),
    live,
    meta,
  ) as Json;
  assert.equal(entry.token, hex('D', 40));
  assert.equal(entry.underlying, hex('5', 40));
});

test('catalog checks reject records that do not form one deployment', () => {
  const relayed = (f: ReturnType<typeof fixture>, relayer: Ref) => ({
    ...f.request,
    deploymentType: 'oxide-relayed' as const,
    relayer,
    nameStack: undefined,
  });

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

  const router = fixture();
  const otherFleet = router.store.addRecord(fleetUnit, 'flt-v7', router.fleetCandidate('https://old.example'), {
    current: false,
  });
  const routedRelayer = router.store.addRecord(
    relayerUnit,
    'rly-v7',
    router.relayerCandidate(router.relayerRequires({ fleet: otherFleet })),
  );
  assert.throws(() => resolveRecords(relayed(router, routedRelayer), router.store), /another router/);

  const unsigned = fixture();
  const { signerAddress: _signer, ...withoutSigner } = unsigned.store.read(unsigned.relayerRef.path);
  const unsignedRef = unsigned.store.add(unitDirectory('relayer', 'rly-v7'), withoutSigner);
  unsigned.store.setCurrent(unitDirectory('relayer', 'rly-v7'), unsignedRef);
  assert.throws(() => resolveRecords(relayed(unsigned, unsignedRef), unsigned.store), /relayer signer address/);

  // A channel belongs to the chain: one on another rollup cannot serve this bridge.
  const elsewhere = fixture();
  const otherPair = elsewhere.store.add(unitDirectory('channel', 'chn-v2'), {
    ...elsewhere.store.read(elsewhere.channelRef.path),
    id: 'chn-v2',
    rollup: hex('3', 40),
  });
  const otherPairRelayer = elsewhere.store.addRecord(
    relayerUnit,
    'rly-v7',
    elsewhere.relayerCandidate(elsewhere.relayerRequires({ channel: otherPair })),
  );
  assert.throws(
    () => resolveRecords(relayed(elsewhere, otherPairRelayer), elsewhere.store),
    /channel is on another chain/,
  );

  const offChain = fixture();
  const offChainBridge = offChain.store.add(unitDirectory('bridge', 'brg-v7'), {
    ...offChain.store.read(offChain.bridgeRef.path),
    rollup: hex('3', 40),
  });
  offChain.store.setCurrent(unitDirectory('bridge', 'brg-v7'), offChainBridge);
  assert.throws(
    () => resolveRecords({ ...offChain.request, bridge: offChainBridge }, offChain.store),
    /bridge receipt was deployed on another chain than its environment/,
  );

  const provisioning = fixture();
  provisioning.store.setCurrent(unitDirectory('nameStack', 'ns-v7'), provisioning.provisionedRef);
  assert.throws(
    () => resolveRecords({ ...provisioning.request, nameStack: provisioning.provisionedRef }, provisioning.store),
    /not an activated name stack/,
  );
});

test('a bridge periphery revision keeps the fleet, host and name stack, and moves the relayer onto it', () => {
  const { store, request, bridge, bridgeRef, relayerRequires, relayerCandidate } = fixture();
  const executor = hex('9', 39) + '1';
  const revisionRef = store.addRecord(
    bridgeUnit,
    'brg-v7',
    {
      ...bridge,
      sourceCommit: 'b'.repeat(40),
      plainWithdrawalExecutor: executor,
      peripheryDeployment: {
        ...(bridge.peripheryDeployment as Json),
        plainWithdrawalExecutor: {
          blockNumber: '1',
          transactionHash: hex('8', 64),
          blockHash: hex('9', 64),
          codeHash: hex('d', 64),
        },
      },
      retiredExecutors: [
        { plainWithdrawalExecutor: bridge.plainWithdrawalExecutor, withdrawalSubsidy: null, revision: bridgeRef },
      ],
    },
    { previous: bridgeRef },
  );
  assert.throws(
    () => resolveRecords({ ...request, bridge: revisionRef }, store),
    /relayer serves another bridge revision/,
  );

  const movedRelayer = store.addRecord(
    relayerUnit,
    'rly-v7',
    relayerCandidate(relayerRequires({ bridge: revisionRef })),
  );
  const records = resolveRecords({ ...request, bridge: revisionRef, relayer: movedRelayer }, store);
  const entry = buildEntry(records, live, meta);
  assert.equal(entry.plainWithdrawalExecutor, executor);
  assert.equal(entry.portal, portal);

  const otherPortal = hex('E', 40);
  const otherBridge = store.addRecord(bridgeUnit, 'brg-v7', {
    ...bridge,
    portal: otherPortal,
    l2Deployment: { ...(bridge.l2Deployment as Json), portal: otherPortal },
  });
  assert.throws(
    () => resolveRecords({ ...request, bridge: otherBridge, relayer: movedRelayer }, store),
    /fleet serves another bridge/,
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
  assert.deepEqual(published.record.requires.relayer?.ref, request.relayer);
  assert.equal(published.record.requires.bridge?.pin, 'exact');
  assert.equal(
    store.keys().some(key => key.includes('/requests/')),
    false,
  );

  assert.equal(planEntry(store, records, buildEntry(records, live, later)).changed, false);
  const warned = planEntry(
    store,
    records,
    buildEntry(records, { ...live, warnings: ['relayer-signer-low-balance'] }, later),
  );
  assert.equal(warned.changed, true);
  const second = publishEntry(store, warned);
  assert.deepEqual(second.record.previous, published.ref);
  assert.equal(second.record.entry.deployedAt, meta.deployedAt);
  assert.equal(second.record.entry.updatedAt, later.updatedAt);

  const bridgeRecords = resolveRecords(
    { ...request, deploymentType: 'oxide-bridge', relayer: undefined, nameStack: undefined },
    store,
  );
  assert.throws(
    () => planEntry(store, bridgeRecords, buildEntry(bridgeRecords, live, later)),
    /lowering oxide-full to oxide-bridge/,
  );
  const raised = { ...bridgeRecords, request: { ...bridgeRecords.request, deploymentId: 'dep-v17' } };
  publishEntry(store, planEntry(store, raised, buildEntry(raised, live, meta)));
  const full = { ...records, request: { ...records.request, deploymentId: 'dep-v17' } };
  assert.equal(planEntry(store, full, buildEntry(full, live, later)).candidate.entry.deploymentType, 'oxide-full');

  const fresh = { ...records, request: { ...records.request, deploymentId: 'dep-v27' } };
  assert.throws(
    () => planEntry(store, fresh, buildEntry(fresh, { ...live, warnings: ['portal-frozen'] }, meta)),
    /Portal is frozen/,
  );
  assert.ok(planEntry(store, records, buildEntry(records, { ...live, warnings: ['portal-frozen'] }, later)).changed);
});

test('the plan digest ignores provenance but detects a changed warning', () => {
  const { store, request } = fixture();
  const entry = buildEntry(resolveRecords(request, store), live, meta);
  assert.equal(
    entryPlanSha256(entry),
    entryPlanSha256({ ...entry, gitSha: 'b'.repeat(40), deployedAt: later.deployedAt, updatedAt: later.updatedAt }),
  );
  assert.notEqual(entryPlanSha256(entry), entryPlanSha256({ ...entry, warnings: ['relayer-signer-low-balance'] }));
});

test('a deployment ID stays on its bridge, and several IDs can share one bridge', () => {
  const { store, request } = fixture();
  const records = resolveRecords(request, store);
  publishEntry(store, planEntry(store, records, buildEntry(records, live, meta)));
  const second = resolveRecords(
    { deploymentId: 'dep-v17', deploymentType: 'oxide-bridge', bridge: request.bridge, fleet: request.fleet },
    store,
  );
  assert.equal(publishEntry(store, planEntry(store, second, buildEntry(second, live, meta))).published, true);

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
