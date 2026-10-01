import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildEntry, nextRevision, parseRequest, resolveRecords, type Catalog, type ComposeRequest,
  type Entry } from '../compose_deployment.js';
import { coreAnchorSha256, parseCoreFacts } from '../core_receipt.js';
import { root } from '../lib/commands.js';

type Json = Record<string, unknown>;
type Ref = { path: string; sha256: string };

const hex = (digit: string, length: number) => `0x${digit.repeat(length)}`;
const portal = hex('1', 40);
const token = hex('2', 64);
const chain = JSON.parse(readFileSync(path.join(root, 'infra/root/env.json'), 'utf8')).environments.dev.chain;
const onChain = { l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash, rollupVersion: chain.rollupVersion,
  rollup: chain.rollup };

// An in-memory catalog whose objects are content addressed like the real one.
function fixture() {
  const objects = new Map<string, unknown>();
  const pointers = new Map<string, Ref>();
  const add = (prefix: string, value: unknown): Ref => {
    const sha256 = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const ref = { path: `oxide-poc/dev/${prefix}/${sha256}.json`, sha256 };
    objects.set(ref.path, value);
    return ref;
  };
  const current = (prefix: string, ref: Ref) => pointers.set(`oxide-poc/dev/${prefix}/`, ref);
  const catalog: Catalog = {
    fetch: ref => {
      assert.ok(objects.has(ref.path), `missing ${ref.path}`);
      return structuredClone(objects.get(ref.path));
    },
    current: prefix => pointers.get(prefix),
  };

  const seedRef = add('deployments/seeds/brg-dev-cust-007', { underlyingAddress: hex('5', 40),
    underlyingCodeHash: hex('6', 64), subsidyOwner: hex('7', 40), rate: '1', globalLimit: '1000',
    fpcFundingCut: '1', withdrawalSubsidyEnabled: false, withdrawalPriceFeedAddress: null,
    withdrawalPriceFeedCodeHash: null });
  const artifactSha = 'e'.repeat(64);
  const facts = { stage: 'core', environment: 'dev', bridgeId: 'brg-dev-cust-007',
    workspace: 'dev__brg-dev-cust-007', sourceCommit: 'a'.repeat(40), seed: seedRef, ...onChain,
    portal, token, proverSubsidy: hex('9', 40),
    withdrawalSubsidy: null, withdrawalPriceFeed: null, plainWithdrawalExecutor: hex('a', 40),
    fpcFunder: hex('b', 40), certManager: hex('c', 40), nitroValidator: hex('d', 40),
    frozenNotesRefundVerifier: hex('e', 40), frozenDepositRefundVerifier: hex('f', 40),
    unprocessedDepositRefundVerifier: hex('A', 40), frozenNotesRefundVkSha256: '1'.repeat(64),
    frozenDepositRefundVkSha256: '2'.repeat(64), unprocessedDepositRefundVkSha256: '3'.repeat(64),
    claimFpc: { beneficiary: hex('4', 64), classId: hex('5', 64), salt: hex('6', 64) },
    l2Deployment: { address: token, portal, verifiedAt: 'checkpointed', classId: hex('7', 64) },
    initialization: { action: 'initialized' },
    portalDeployment: { blockNumber: '1', transactionHash: hex('8', 64), blockHash: hex('9', 64),
      codeHash: hex('a', 64) },
    peripheryDeployment: { withdrawalSubsidy: null,
      plainWithdrawalExecutor: { blockNumber: '1', transactionHash: hex('8', 64), blockHash: hex('9', 64),
        codeHash: hex('b', 64) },
      proverSubsidy: { blockNumber: '1', transactionHash: hex('8', 64), blockHash: hex('9', 64),
        codeHash: hex('c', 64) } },
    l2Artifact: { path: `oxide-poc/dev/artifacts/contracts/l2-token/${artifactSha}/OxideToken.json`,
      sha256: artifactSha, classId: hex('7', 64) } };
  const core = { ...facts, anchorSha256: coreAnchorSha256(parseCoreFacts(facts)), previous: null,
    retiredExecutors: [] as unknown[] };
  const coreRef = add('deployments/bridge/brg-dev-cust-007', core);
  current('deployments/bridge/brg-dev-cust-007', coreRef);
  const artifact = (kind: string, file: string) => ({
    path: `oxide-poc/dev/artifacts/host/${kind}/${'f'.repeat(64)}/${file}`, sha256: 'f'.repeat(64) });
  const hostRef = add('deployments/host/enc-dev-cust-007-abc', {
    environment: 'dev', hostReleaseId: 'enc-dev-cust-007-abc', core: coreRef,
    sourceCommit: 'a'.repeat(40), builder: {}, dockerImageId: `sha256:${'f'.repeat(64)}`,
    eif: artifact('eif', 'oxide.eif'), hostRuntimeBundle: artifact('runtime', 'host-runtime.tar.gz'),
    proxyBundle: artifact('proxy', 'proxy.bundle'),
    measurements: { PCR0: 'AB'.repeat(48), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
    bridgeContext: { PORTAL_ADDRESS: portal, L1_CHAIN_ID: String(chain.chainId), L2_TOKEN_ADDRESS: token,
      ROLLUP_VERSION: chain.rollupVersion } });
  const image = (name: string) => `537528034684.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${'1'.repeat(64)}`;
  const registrarRef = add('deployments/service/registrar', { service: 'registrar',
    image: image('registrar') });
  const routerRef = add('deployments/service/router', { service: 'router', image: image('router') });
  const fleetRecord = (routerUrl: string) => ({ environment: 'dev', fleetId: 'flt-dev-cust-007',
    core: coreRef, host: hostRef, services: { registrar: registrarRef, router: routerRef },
    outputs: { services: { router_url: routerUrl, registrar_image: image('registrar'), router_image: image('router') },
      releases: { host_id: 'enc-dev-cust-007-abc' } },
    readiness: { ready: true } });
  const fleetRef = add('deployments/fleet/flt-dev-cust-007', fleetRecord('https://flt-dev-cust-007.example'));
  current('deployments/fleet/flt-dev-cust-007', fleetRef);
  const operations = { stage: 'verified', environment: 'dev', operationsId: 'ops-dev-001', ...onChain,
    executor: { address: hex('B', 40), codeHash: hex('b', 64) },
    broadcaster: { address: hex('c', 64), classId: hex('d', 64) } };
  const operationsRef = add('deployments/operations/ops-dev-001', operations);
  const relayer = { stage: 'verified', environment: 'dev', relayerId: 'rly-dev-cust-007',
    core: coreRef, operations: operationsRef, fleet: fleetRef, signerAddress: hex('C', 40),
    foundation: { aws_region: 'eu-west-2' }, runtime: { portal_address: portal },
    readiness: { submission: true } };
  const relayerRef = add('deployments/relayer/rly-dev-cust-007', relayer);
  current('deployments/relayer/rly-dev-cust-007', relayerRef);
  const contracts = { portalAddress: portal, nameRegistryAddress: hex('D', 40),
    accountMetadataRegistryAddress: hex('E', 40), registrationControllerAddress: hex('F', 40),
    namePortalAddress: hex('0', 39) + '1', sipaFactoryAddress: hex('0', 39) + '2',
    depositSIPAAddress: hex('0', 39) + '3', registrationSIPAAddress: hex('0', 39) + '4',
    resolverAddress: hex('0', 39) + '5', resolverVerifierAddress: hex('0', 39) + '6',
    resolverTranscriptAddress: hex('0', 39) + '7', entryPointAddress: '0x4337084d9e255ff0702461cf8895ce9e3b5ff108' };
  const provisionedRef = add('deployments/name-stack/ns-dev-007', { stage: 'provisioned',
    namestackId: 'ns-dev-007', core: coreRef, operations: operationsRef, contracts,
    accountFactoryPins: { factory: hex('0', 39) + '8' }, runtime: { public_url: 'https://ns-dev-007.example/' } });
  const nameStackRef = add('deployments/name-stack/ns-dev-007', { stage: 'activated',
    environment: 'dev', namestackId: 'ns-dev-007', provisioned: provisionedRef, relayer: relayerRef,
    core: coreRef, operations: operationsRef });
  current('deployments/name-stack/ns-dev-007', nameStackRef);
  const request: ComposeRequest = { deploymentId: 'dep-dev-007', deploymentType: 'oxide-full', core: coreRef,
    fleet: fleetRef, relayer: relayerRef, nameStack: nameStackRef };
  return { objects, catalog, add, current, request, core, operations, relayer, fleetRecord, coreRef, fleetRef,
    relayerRef };
}

const live = { portalOwner: hex('9', 40), warnings: [] };
const meta = { gitSha: 'a'.repeat(40), deployedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' };

test('the request must name a deployment ID and exactly the receipts its type requires', () => {
  const ref = (component: string) => ({ path: `oxide-poc/dev/deployments/${component}/x/${'a'.repeat(64)}.json`,
    sha256: 'a'.repeat(64) });
  const parse = (type: string, refs: unknown[], id = 'dep-dev-007') => parseRequest(id, type, refs, 'dev');
  assert.equal(parse('oxide-bridge', [ref('bridge'), ref('fleet')]).deploymentId, 'dep-dev-007');
  assert.throws(() => parse('oxide-bridge', [ref('bridge'), ref('fleet'), ref('relayer')]),
    /takes exactly 2 receipt references/);
  assert.throws(() => parse('oxide-full', [ref('bridge'), ref('fleet'), ref('relayer')]),
    /takes exactly 4 receipt references/);
  assert.throws(() => parse('oxide-relayed', [ref('bridge'), ref('relayer'), ref('fleet')]), /wrong component/);
  assert.throws(() => parse('oxide-max', []), /unknown deployment type/);
  assert.throws(() => parse('oxide-bridge', [ref('bridge'), ref('fleet')], 'brg-dev-cust-007'),
    /deployment ID must look like dep-dev-<name>/);
  assert.throws(() => parse('oxide-bridge', [ref('bridge'), ref('fleet')], 'dep-prod-007'), /dep-dev-<name>/);
});

test('a full entry is the flat field list of the design example, in order', () => {
  const { catalog, request } = fixture();
  const entry = buildEntry(resolveRecords(request, 'dev', catalog), live, meta) as Json;
  const doc = readFileSync(path.join(root, 'docs/deployment-composition.md'), 'utf8');
  const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(doc)![1]!) as Json;
  assert.deepEqual(Object.keys(entry), Object.keys(example));
  assert.ok(Object.values(entry).every(value => typeof value === 'string' || Array.isArray(value)));
  assert.equal(entry.deploymentId, 'dep-dev-007');
  assert.equal(entry.bridgeId, 'brg-dev-cust-007');
  assert.equal(entry.token, hex('5', 40));
  assert.equal(entry.withdrawalSubsidy, hex('0', 40));
  assert.equal(entry.pcr0, 'ab'.repeat(48));
  assert.equal(entry.enclaveUrl, 'https://flt-dev-cust-007.example/rpc');
  assert.equal(entry.relayerAddress, hex('C', 40));
  assert.equal(entry.zkTranscriptLib, hex('0', 39) + '7');
  assert.equal(entry.resolverGatewayUrl, 'https://ns-dev-007.example/{sender}/{data}.json');
});

test('lower types stop at their own fields', () => {
  const { catalog, request } = fixture();
  const bridge = buildEntry(resolveRecords({ deploymentId: 'dep-dev-007-bridge', deploymentType: 'oxide-bridge',
    core: request.core, fleet: request.fleet }, 'dev', catalog), live, meta) as Json;
  assert.equal(Object.keys(bridge).at(-1), 'enclaveUrl');
  assert.equal(bridge.operationExecutor, undefined);
  const relayed = buildEntry(resolveRecords({ ...request, deploymentType: 'oxide-relayed', nameStack: undefined },
    'dev', catalog), live, meta) as Json;
  assert.equal(Object.keys(relayed).at(-1), 'relayerAddress');
  assert.equal(relayed.nameRegistry, undefined);
});

test('catalog checks reject records that do not form one deployment', () => {
  const stale = fixture();
  stale.current('deployments/fleet/flt-dev-cust-007', stale.add('deployments/fleet/flt-dev-cust-007',
    { ...stale.fleetRecord('https://flt-dev-cust-007.example'), amiId: 'ami-1' }));
  assert.throws(() => resolveRecords(stale.request, 'dev', stale.catalog), /fleet's current revision/);

  const superseded = fixture();
  superseded.current('deployments/bridge/brg-dev-cust-007', superseded.add('deployments/bridge/brg-dev-cust-007',
    { ...superseded.core, proverSubsidy: hex('D', 40), previous: superseded.coreRef }));
  assert.throws(() => resolveRecords(superseded.request, 'dev', superseded.catalog),
    /core reference is not the bridge's current revision/);

  const router = fixture();
  const otherFleet = router.add('deployments/fleet/flt-dev-cust-007', router.fleetRecord('https://old.example'));
  const relayerRef = router.add('deployments/relayer/rly-dev-cust-007', { ...router.relayer, fleet: otherFleet });
  router.current('deployments/relayer/rly-dev-cust-007', relayerRef);
  assert.throws(() => resolveRecords({ ...router.request, deploymentType: 'oxide-relayed', relayer: relayerRef,
    nameStack: undefined }, 'dev', router.catalog), /another router/);

  const unsigned = fixture();
  const { signerAddress: _signer, ...withoutSigner } = unsigned.relayer;
  const unsignedRef = unsigned.add('deployments/relayer/rly-dev-cust-007', withoutSigner);
  unsigned.current('deployments/relayer/rly-dev-cust-007', unsignedRef);
  assert.throws(() => resolveRecords({ ...unsigned.request, deploymentType: 'oxide-relayed', relayer: unsignedRef,
    nameStack: undefined }, 'dev', unsigned.catalog), /relayer signer address/);

  // An operations pair belongs to the chain: one on another rollup cannot serve this bridge.
  const elsewhere = fixture();
  const otherPair = elsewhere.add('deployments/operations/ops-dev-002', { ...elsewhere.operations,
    operationsId: 'ops-dev-002', rollup: hex('3', 40) });
  const otherPairRelayer = elsewhere.add('deployments/relayer/rly-dev-cust-007',
    { ...elsewhere.relayer, operations: otherPair });
  elsewhere.current('deployments/relayer/rly-dev-cust-007', otherPairRelayer);
  assert.throws(() => resolveRecords({ ...elsewhere.request, deploymentType: 'oxide-relayed',
    relayer: otherPairRelayer, nameStack: undefined }, 'dev', elsewhere.catalog), /operations pair is on another chain/);

  const offChain = fixture();
  const offChainFacts = { ...offChain.core, rollup: hex('3', 40) };
  const offChainCore = offChain.add('deployments/bridge/brg-dev-cust-007', { ...offChainFacts,
    anchorSha256: coreAnchorSha256(parseCoreFacts(offChainFacts)) });
  offChain.current('deployments/bridge/brg-dev-cust-007', offChainCore);
  assert.throws(() => resolveRecords({ ...offChain.request, core: offChainCore }, 'dev', offChain.catalog),
    /core receipt was deployed on another chain than the environment/);

  const provisioning = fixture();
  const provisioned = provisioning.add('deployments/name-stack/ns-dev-007',
    { stage: 'provisioned', environment: 'dev', namestackId: 'ns-dev-007' });
  provisioning.current('deployments/name-stack/ns-dev-007', provisioned);
  assert.throws(() => resolveRecords({ ...provisioning.request, nameStack: provisioned }, 'dev',
    provisioning.catalog), /not an activated name stack/);
});

test('a core periphery revision keeps the fleet, host and name stack, and moves the relayer onto it', () => {
  const { catalog, add, current, request, core, coreRef, relayer } = fixture();
  const executor = hex('9', 39) + '1';
  const revision = { ...core, sourceCommit: 'b'.repeat(40), plainWithdrawalExecutor: executor,
    peripheryDeployment: { ...core.peripheryDeployment, plainWithdrawalExecutor: { ...core.peripheryDeployment
      .plainWithdrawalExecutor, codeHash: hex('d', 64) } }, previous: coreRef,
    retiredExecutors: [{ plainWithdrawalExecutor: core.plainWithdrawalExecutor, withdrawalSubsidy: null,
      revision: coreRef }] };
  const revisionRef = add('deployments/bridge/brg-dev-cust-007', revision);
  current('deployments/bridge/brg-dev-cust-007', revisionRef);
  assert.throws(() => resolveRecords({ ...request, core: revisionRef }, 'dev', catalog),
    /relayer serves another core revision/);

  const movedRelayer = add('deployments/relayer/rly-dev-cust-007', { ...relayer, core: revisionRef });
  current('deployments/relayer/rly-dev-cust-007', movedRelayer);
  const records = resolveRecords({ ...request, core: revisionRef, relayer: movedRelayer }, 'dev', catalog);
  const entry = buildEntry(records, live, meta);
  assert.equal(entry.plainWithdrawalExecutor, executor);
  assert.equal(entry.portal, portal);

  const facts = { ...core, portal: hex('E', 40), l2Deployment: { ...core.l2Deployment, portal: hex('E', 40) } };
  const otherBridge = add('deployments/bridge/brg-dev-cust-007', { ...facts,
    anchorSha256: coreAnchorSha256(parseCoreFacts(facts)) });
  current('deployments/bridge/brg-dev-cust-007', otherBridge);
  assert.throws(() => resolveRecords({ ...request, core: otherBridge, relayer: movedRelayer }, 'dev', catalog),
    /fleet serves another bridge/);
});

test('a revision is published only when a field other than provenance changes', () => {
  const { catalog, request } = fixture();
  const records = resolveRecords(request, 'dev', catalog);
  const first = buildEntry(records, live, meta);
  assert.equal(nextRevision(undefined, first), first);
  const later = { gitSha: 'b'.repeat(40), deployedAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z' };
  assert.equal(nextRevision(first, buildEntry(records, live, later)), undefined);
  const warned = nextRevision(first, buildEntry(records, { ...live, warnings: ['relayer-signer-low-balance'] }, later));
  assert.equal(warned?.deployedAt, meta.deployedAt);
  assert.equal(warned?.updatedAt, later.updatedAt);
  const bridge = buildEntry(resolveRecords({ ...request, deploymentType: 'oxide-bridge', relayer: undefined,
    nameStack: undefined }, 'dev', catalog), live, later);
  assert.throws(() => nextRevision(first, bridge), /lowering oxide-full to oxide-bridge/);
  assert.equal((nextRevision(bridge, first) as Entry).deploymentType, 'oxide-full');
  assert.throws(() => nextRevision(undefined, buildEntry(records, { ...live, warnings: ['portal-frozen'] }, meta)),
    /Portal is frozen/);
  assert.ok(nextRevision(first, buildEntry(records, { ...live, warnings: ['portal-frozen'] }, later)));
});

test('a deployment ID stays on its bridge, and several IDs can share one bridge', () => {
  const { catalog, request } = fixture();
  const full = buildEntry(resolveRecords(request, 'dev', catalog), live, meta);
  const second = buildEntry(resolveRecords({ deploymentId: 'dep-dev-007-bridge', deploymentType: 'oxide-bridge',
    core: request.core, fleet: request.fleet }, 'dev', catalog), live, meta);
  assert.equal(second.bridgeId, full.bridgeId);
  assert.equal(nextRevision(undefined, second), second);
  assert.throws(() => nextRevision(full, second), /another deployment/);
  const moved = { ...full, bridgeId: 'brg-dev-cust-008', portal: hex('f', 40) };
  assert.throws(() => nextRevision(full, moved), /dep-dev-007 is bound to brg-dev-cust-007/);
});
