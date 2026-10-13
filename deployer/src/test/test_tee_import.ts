import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { BridgeReceipt } from '../bridge/bridge_receipt.js';
import { revisionRollupVersion } from '../lib/l2.js';
import { fleetUnit } from '../tee/fleet_record.js';
import type { HostRelease } from '../tee/host_release.js';
import { importedReleaseId, stagePublicRelease } from '../tee/import_tee_release.js';
import { discoveryPath, publicTeeRelease } from '../tee/public_artifacts.js';
import { addBridge, chain, dependsOn, fakeAws, l2, portal, token } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const eif = Buffer.from('one approved EIF');
const runtime = Buffer.from('published host runtime');
const proxy = Buffer.from('published proxy bundle');
const tokenArtifact = Buffer.from('{"name":"OxideToken"}\n');
const blobs = [eif, runtime, proxy, tokenArtifact];
const ref = (bytes: Buffer) => ({ path: `ignored/${digest(bytes)}`, sha256: digest(bytes) });

// The public release of a Portal deployed in another environment, as publish_public_tee_artifacts writes it.
function publicRelease(values: { l1ChainId?: number; portal?: string } = {}) {
  const l1ChainId = values.l1ChainId ?? chain.chainId;
  const host = {
    environment: 'sky-staging', hostReleaseId: 'enc-742f467130b6', sourceCommit: 'a'.repeat(40),
    dockerImageId: `sha256:${'b'.repeat(64)}`, builder: { nitroCli: '1.5.0' },
    requires: { bridge: { kind: 'bridge', id: 'brg-sky', pin: 'identity',
      anchorSha256: 'c'.repeat(64), ref: { path: 'ignored/bridge', sha256: 'd'.repeat(64) } } },
    bridgeContext: { PORTAL_ADDRESS: values.portal ?? portal, L1_CHAIN_ID: String(l1ChainId),
      L2_TOKEN_ADDRESS: token, ROLLUP_VERSION: l2.rollupVersion },
    eif: ref(eif), hostRuntimeBundle: ref(runtime), proxyBundle: ref(proxy),
    measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
  } as HostRelease;
  const bridge = {
    l1ChainId, l1GenesisHash: chain.genesisHash, portal: values.portal ?? portal, rollup: l2.rollup,
    rollupVersion: l2.rollupVersion, token, portalDeployment: { blockNumber: '123', codeHash: `0x${'d'.repeat(64)}` },
    l2Artifact: { ...ref(tokenArtifact), classId: `0x${'e'.repeat(64)}` },
  } as BridgeReceipt;
  return publicTeeRelease(host, bridge);
}

// A directory laid out as stagePublicRelease leaves it.
function writeStage(directory: string, release: ReturnType<typeof publicRelease>): string {
  mkdirSync(path.join(directory, 'blobs'), { recursive: true });
  writeFileSync(path.join(directory, 'manifest.json'), release.manifestBytes);
  writeFileSync(path.join(directory, 'release.json'), release.discoveryBytes);
  for (const bytes of blobs) writeFileSync(path.join(directory, 'blobs', digest(bytes)), bytes);
  return directory;
}

// What import_tee_release prints once it has measured the EIF, checked the token artifact and read the Portal.
function writeCheck(directory: string, release: ReturnType<typeof publicRelease>): string {
  const manifest = JSON.parse(release.manifestBytes.toString());
  const file = path.join(directory, `import-check-${digest(release.manifestBytes).slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify({
    portal: manifest.bridge.portal, manifest: release.discovery.manifest, measurements: manifest.measurements,
  }));
  return file;
}

test('an import stages exactly the release the Portal discovery document names', async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-import-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const release = publicRelease();
  let served = new Map<string, Buffer>([
    [discoveryPath(release.discovery), release.discoveryBytes],
    [release.discovery.manifest.path, release.manifestBytes],
    ...blobs.map(bytes => [`tee/v1/blobs/${digest(bytes)}`, bytes] as [string, Buffer]),
  ]);
  const server = createServer((request, response) => {
    const bytes = served.get(String(request.url).slice(1));
    response.statusCode = bytes ? 200 : 404;
    response.end(bytes ?? 'not found');
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const registry = `http://127.0.0.1:${address.port}/`;

  const staged = await stagePublicRelease(registry, chain.chainId, portal, path.join(directory, 'good'));
  assert.deepEqual(staged.manifestBytes, release.manifestBytes);
  await assert.rejects(stagePublicRelease(registry, chain.chainId, `0x${'9'.repeat(40)}`, path.join(directory, 'none')),
    /HTTP 404/);
  served = new Map(served).set(`tee/v1/blobs/${digest(eif)}`, Buffer.from('another EIF'));
  await assert.rejects(stagePublicRelease(registry, chain.chainId, portal, path.join(directory, 'tampered')),
    /staged oxide.eif SHA256 mismatch/);
});

test('a fleet runs an imported release with no bridge here and is fixed to its Portal', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-import-fleet-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalog = fakeAws(directory);
  const env: NodeJS.ProcessEnv = { ...process.env, ...catalog.env };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  // The host bundles publish_tee_host_bundles published from the deploy commit.
  const runtimeRef = catalog.addBytes('artifacts/host/runtime', Buffer.from('our runtime'), 'host-runtime.tar.gz');
  const proxyRef = catalog.addBytes('artifacts/host/proxy', Buffer.from('our proxy'), 'proxy.bundle');
  const receipt = path.join(directory, 'bundle-receipt.json');
  writeFileSync(receipt, JSON.stringify({ sourceCommit: 'f'.repeat(40), hostRuntimeBundle: runtimeRef, proxyBundle: proxyRef }));
  const release = publicRelease();
  const stage = writeStage(path.join(directory, 'stage'), release);
  const check = writeCheck(directory, release);

  const imported = invoke('publish_imported_tee_release', stage, check, receipt, 'test-bucket');
  assert.equal(imported.status, 0, imported.stderr);
  const hostRef = JSON.parse(imported.stdout);
  const host = catalog.read(hostRef.path) as unknown as HostRelease;
  assert.deepEqual(host.requires, {});
  assert.equal(host.hostReleaseId,
    importedReleaseId(JSON.parse(release.manifestBytes.toString()), release.discovery.manifest.sha256,
      runtimeRef.sha256, proxyRef.sha256));
  assert.deepEqual(host.publicRelease?.manifest, release.discovery.manifest);
  assert.equal(host.publicRelease?.hostSourceCommit, 'f'.repeat(40));
  assert.equal(host.eif.path, `oxide-poc/dev/artifacts/host/eif/${digest(eif)}/oxide.eif`);
  assert.deepEqual(host.hostRuntimeBundle, runtimeRef);
  assert.equal(host.publicRelease?.l2Artifact.path,
    `oxide-poc/dev/artifacts/contracts/l2-token/${digest(tokenArtifact)}/OxideToken.json`);
  const keys = catalog.keys().length;
  const again = invoke('publish_imported_tee_release', stage, check, receipt, 'test-bucket');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), hostRef);
  assert.equal(catalog.keys().length, keys);
  // Publishing is bound to what import_tee_release verified: a record naming another release publishes nothing.
  const stale = path.join(directory, 'stale-check.json');
  writeFileSync(stale, JSON.stringify({ portal,
    manifest: { path: `tee/v1/releases/${'0'.repeat(64)}.json`, sha256: '0'.repeat(64) }, measurements: {} }));
  assert.match(invoke('publish_imported_tee_release', stage, stale, receipt, 'test-bucket').stderr,
    /not verified by import_tee_release/);
  assert.equal(catalog.keys().length, keys);
  const mainnetRelease = publicRelease({ l1ChainId: 1 });
  const mainnet = writeStage(path.join(directory, 'mainnet'), mainnetRelease);
  assert.match(invoke('publish_imported_tee_release', mainnet, writeCheck(directory, mainnetRelease), receipt,
    'test-bucket').stderr, /another chain than dev/);
  assert.equal(catalog.keys().length, keys);
  // The registrar's funding step takes the L2 from the imported host release when there is no bridge.
  const saved = { PATH: process.env.PATH, FAKE_S3_MAP: process.env.FAKE_S3_MAP };
  Object.assign(process.env, catalog.env);
  try {
    assert.equal(revisionRollupVersion('test-bucket', 'dev', hostRef), l2.rollupVersion);
  } finally {
    Object.assign(process.env, saved);
  }

  // The fleet stages take the imported release with no bridge reference.
  const image = (name: 'registrar' | 'router', digit: string) =>
    catalog.add(`deployments/service/${name}`, {
      environment: 'dev',
      service: name,
      image: `123456789012.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${digit.repeat(64)}`,
    });
  Object.assign(env, {
    TEE_HOST_REFERENCE: JSON.stringify(hostRef),
    TEE_REGISTRAR_REFERENCE: JSON.stringify(image('registrar', '1')),
    TEE_ROUTER_REFERENCE: JSON.stringify(image('router', '2')),
    TEE_STATE_BUCKET: 'test-state-bucket',
    ALERTS_TOPIC_ARN: 'arn:aws:sns:eu-west-2:000000000000:alerts',
    RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test',
  });
  const output = path.join(directory, 'fleet');
  const prepared = invoke('prepare_fleet', 'services', 'flt-sky', output, 'test-bucket', '1');
  assert.equal(prepared.status, 0, prepared.stderr);
  const vars = JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'));
  assert.deepEqual(vars.releases, [{ id: host.hostReleaseId, host_release: hostRef, bridge: null }]);
  const { ref: bridge } = addBridge(catalog, 'brg-dev');
  env.TEE_BRIDGE_REFERENCE = JSON.stringify(bridge);
  assert.match(invoke('prepare_fleet', 'services', 'flt-other', path.join(directory, 'other'), 'test-bucket', '1').stderr,
    /host release was built for another bridge/);
  delete env.TEE_BRIDGE_REFERENCE;
  // A fleet of a bridge keeps its bridge: it cannot switch to an imported release.
  catalog.addRecord(fleetUnit, 'flt-legacy', {
    stage: 'ready',
    requires: { bridge: dependsOn(catalog, 'identity', bridge) },
    host: { path: `oxide-poc/dev/deployments/host/enc-0123456789ab/${'a'.repeat(64)}.json`, sha256: 'a'.repeat(64) },
    services: { registrar: JSON.parse(String(env.TEE_REGISTRAR_REFERENCE)), router: JSON.parse(String(env.TEE_ROUTER_REFERENCE)) },
    amiId: 'ami-1234abcd',
    outputs: { platform: {}, services: {}, releases: { host_id: 'enc-0123456789ab' } },
    readiness: { ready: true },
  });
  assert.match(invoke('prepare_fleet', 'services', 'flt-legacy', path.join(directory, 'legacy'), 'test-bucket', '1').stderr,
    /host release was built for another bridge/);

  const tfOutput = (value: unknown) => ({ value, type: 'string', sensitive: false });
  writeFileSync(path.join(output, 'platform-outputs.json'), JSON.stringify({ fleet_id: tfOutput('flt-sky') }));
  writeFileSync(path.join(output, 'services-outputs.json'), JSON.stringify({
    // No bridge_ref: Terraform leaves the null output out of `terraform output -json`.
    fleet_id: tfOutput('flt-sky'), host_ref: tfOutput(hostRef),
    registrar_image: tfOutput(vars.registrar_image), router_image: tfOutput(vars.router_image),
    registrar_task_definition_arn: tfOutput('registrar-task'), router_task_definition_arn: tfOutput('router-task'),
  }));
  writeFileSync(path.join(output, 'releases-outputs.json'), JSON.stringify({
    fleet_id: tfOutput('flt-sky'), host_id: tfOutput(host.hostReleaseId), host_ref: tfOutput(hostRef),
    host_ami_id: tfOutput('ami-1234abcd'),
  }));
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify({
    ready: true, hostReleaseId: host.hostReleaseId,
    runningTaskDefinitions: { registrar: 'registrar-task', router: 'router-task' },
  }));
  const published = invoke('publish_fleet', 'flt-sky', output, 'test-bucket');
  assert.equal(published.status, 0, published.stderr);
  const fleet = catalog.read(JSON.parse(published.stdout).path);
  assert.deepEqual(fleet.requires, {});
  assert.deepEqual(fleet.portal, { l1ChainId: chain.chainId, address: portal.toLowerCase() });

  // The first revision fixed the fleet's Portal; a release for another Portal needs a new fleet ID.
  const otherRelease = publicRelease({ portal: `0x${'7'.repeat(40)}` });
  const otherStage = writeStage(path.join(directory, 'other-portal'), otherRelease);
  const other = invoke('publish_imported_tee_release', otherStage, writeCheck(directory, otherRelease), receipt,
    'test-bucket');
  assert.equal(other.status, 0, other.stderr);
  env.TEE_HOST_REFERENCE = other.stdout;
  assert.match(invoke('prepare_fleet', 'services', 'flt-sky', output, 'test-bucket', '1').stderr,
    /portal is fixed for flt-sky; a new value needs a new fleet ID/);
});
