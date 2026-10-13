import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { revisionRollupVersion } from '../lib/l2.js';
import { fleetUnit } from '../tee/fleet_record.js';
import type { HostRelease } from '../tee/host_release.js';
import { importedReleaseId, stagePublicRelease } from '../tee/import_tee_release.js';
import { type RegistryFacts, discoveryPath, pcr0Hash, publicTeeRelease } from '../tee/public_artifacts.js';
import { addBridgeFactory, chain, dependsOn, fakeAws, hostRelease, l2 } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const eif = Buffer.from('one accepted EIF');
const runtime = Buffer.from('published host runtime');
const proxy = Buffer.from('published proxy bundle');
const blobs = [eif, runtime, proxy];
const ref = (bytes: Buffer) => ({ path: `ignored/${digest(bytes)}`, sha256: digest(bytes) });
const teeRegistry = `0x${'7'.repeat(40)}`;
const pcr0 = 'A'.repeat(96);

// The public release of a TeeRegistry deployed in another environment, as publish_public_tee_artifacts writes it.
function publicRelease(values: { l1ChainId?: number; teeRegistry?: string } = {}) {
  const l1ChainId = values.l1ChainId ?? chain.chainId;
  const host = {
    environment: 'sky-staging', hostReleaseId: 'enc-742f467130b6', sourceCommit: 'a'.repeat(40),
    dockerImageId: `sha256:${'b'.repeat(64)}`, builder: { nitroCli: '1.5.0' },
    eif: ref(eif), hostRuntimeBundle: ref(runtime), proxyBundle: ref(proxy),
    measurements: { PCR0: pcr0, PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
  } as HostRelease;
  const registry: RegistryFacts = {
    l1ChainId, l1GenesisHash: chain.genesisHash.toLowerCase(), address: values.teeRegistry ?? teeRegistry,
    rollup: l2.rollup.toLowerCase(), rollupVersion: l2.rollupVersion, pcr0Hash: pcr0Hash(pcr0),
    deployment: { blockNumber: '123', codeHash: `0x${'d'.repeat(64)}` },
  };
  return publicTeeRelease(host, registry);
}

// A directory laid out as stagePublicRelease leaves it.
function writeStage(directory: string, release: ReturnType<typeof publicRelease>): string {
  mkdirSync(path.join(directory, 'blobs'), { recursive: true });
  writeFileSync(path.join(directory, 'manifest.json'), release.manifestBytes);
  writeFileSync(path.join(directory, 'release.json'), release.discoveryBytes);
  for (const bytes of blobs) writeFileSync(path.join(directory, 'blobs', digest(bytes)), bytes);
  return directory;
}

// What import_tee_release prints once it has measured the EIF and read the TeeRegistry.
function writeCheck(directory: string, release: ReturnType<typeof publicRelease>): string {
  const manifest = JSON.parse(release.manifestBytes.toString());
  const file = path.join(directory, `import-check-${digest(release.manifestBytes).slice(0, 8)}.json`);
  writeFileSync(file, JSON.stringify({
    teeRegistry: manifest.teeRegistry.address, manifest: release.discovery.manifest,
    measurements: manifest.measurements,
  }));
  return file;
}

test('an import stages exactly the release the TeeRegistry discovery document names', async t => {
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

  const staged = await stagePublicRelease(registry, chain.chainId, teeRegistry, path.join(directory, 'good'));
  assert.deepEqual(staged.manifestBytes, release.manifestBytes);
  await assert.rejects(stagePublicRelease(registry, chain.chainId, `0x${'9'.repeat(40)}`, path.join(directory, 'none')),
    /HTTP 404/);
  served = new Map(served).set(`tee/v1/blobs/${digest(eif)}`, Buffer.from('another EIF'));
  await assert.rejects(stagePublicRelease(registry, chain.chainId, teeRegistry, path.join(directory, 'tampered')),
    /staged oxide.eif SHA256 mismatch/);
});

test('a fleet runs an imported release with no bridge factory here and is fixed to its TeeRegistry', t => {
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
  assert.equal('requires' in host, false);
  assert.deepEqual(host.publicRelease?.teeRegistry, {
    l1ChainId: chain.chainId, address: teeRegistry, rollupVersion: l2.rollupVersion,
    deployment: { blockNumber: '123', codeHash: `0x${'d'.repeat(64)}` },
  });
  assert.equal(host.hostReleaseId,
    importedReleaseId(JSON.parse(release.manifestBytes.toString()), release.discovery.manifest.sha256,
      runtimeRef.sha256, proxyRef.sha256));
  assert.deepEqual(host.publicRelease?.manifest, release.discovery.manifest);
  assert.equal(host.publicRelease?.hostSourceCommit, 'f'.repeat(40));
  assert.equal(host.eif.path, `oxide-poc/dev/artifacts/host/eif/${digest(eif)}/oxide.eif`);
  assert.deepEqual(host.hostRuntimeBundle, runtimeRef);
  const keys = catalog.keys().length;
  const again = invoke('publish_imported_tee_release', stage, check, receipt, 'test-bucket');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), hostRef);
  assert.equal(catalog.keys().length, keys);
  // Publishing is bound to what import_tee_release verified: a record naming another release publishes nothing.
  const stale = path.join(directory, 'stale-check.json');
  writeFileSync(stale, JSON.stringify({ teeRegistry,
    manifest: { path: `tee/v1/releases/${'0'.repeat(64)}.json`, sha256: '0'.repeat(64) }, measurements: {} }));
  assert.match(invoke('publish_imported_tee_release', stage, stale, receipt, 'test-bucket').stderr,
    /not verified by import_tee_release/);
  assert.equal(catalog.keys().length, keys);
  const mainnetRelease = publicRelease({ l1ChainId: 1 });
  const mainnet = writeStage(path.join(directory, 'mainnet'), mainnetRelease);
  assert.match(invoke('publish_imported_tee_release', mainnet, writeCheck(directory, mainnetRelease), receipt,
    'test-bucket').stderr, /another chain than dev/);
  assert.equal(catalog.keys().length, keys);
  // The L2 of an imported host release is the one its TeeRegistry sends registration messages to.
  const saved = { PATH: process.env.PATH, FAKE_S3_MAP: process.env.FAKE_S3_MAP };
  Object.assign(process.env, catalog.env);
  try {
    assert.equal(revisionRollupVersion('test-bucket', 'dev', hostRef), l2.rollupVersion);
  } finally {
    Object.assign(process.env, saved);
  }

  // The fleet stages take the imported release with no bridge factory reference.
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
  assert.deepEqual(vars.releases, [{ id: host.hostReleaseId, host_release: hostRef }]);
  assert.equal(vars.bridge_factory, null);
  assert.deepEqual(vars.tee_registry, {
    address: teeRegistry, deployment_block: '123', code_hash: `0x${'d'.repeat(64)}`, l1_chain_id: chain.chainId, rollup_version: l2.rollupVersion,
  });
  // A fleet of a bridge factory runs only releases built here.
  const builtHere = catalog.add('deployments/host/enc-0123456789ab', hostRelease('enc-0123456789ab', { pcr0 }));
  const { ref: factory } = addBridgeFactory(catalog, 'bfc-dev', builtHere, { pcr0 });
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(factory);
  assert.match(invoke('prepare_fleet', 'services', 'flt-other', path.join(directory, 'other'), 'test-bucket', '1').stderr,
    /imported from the public registry; select no bridge factory/);
  delete env.TEE_BRIDGE_FACTORY_REFERENCE;
  // A fleet of a bridge factory keeps its factory: it cannot switch to an imported release.
  catalog.addRecord(fleetUnit, 'flt-legacy', {
    stage: 'ready',
    requires: { bridgeFactory: dependsOn(catalog, 'identity', factory) },
    host: builtHere,
    services: { registrar: JSON.parse(String(env.TEE_REGISTRAR_REFERENCE)), router: JSON.parse(String(env.TEE_ROUTER_REFERENCE)) },
    amiId: 'ami-1234abcd',
    outputs: { platform: {}, services: {}, releases: { host_id: 'enc-0123456789ab' } },
    readiness: { ready: true },
  });
  assert.match(invoke('prepare_fleet', 'services', 'flt-legacy', path.join(directory, 'legacy'), 'test-bucket', '1').stderr,
    /imported from the public registry; select no bridge factory/);

  const tfOutput = (value: unknown) => ({ value, type: 'string', sensitive: false });
  writeFileSync(path.join(output, 'platform-outputs.json'), JSON.stringify({ fleet_id: tfOutput('flt-sky') }));
  writeFileSync(path.join(output, 'services-outputs.json'), JSON.stringify({
    // No bridge_factory_ref: Terraform leaves the null output out of `terraform output -json`.
    fleet_id: tfOutput('flt-sky'), host_ref: tfOutput(hostRef), tee_registry: tfOutput(teeRegistry),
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
  assert.deepEqual(fleet.teeRegistry, { l1ChainId: chain.chainId, address: teeRegistry });

  // The first revision fixed the fleet's TeeRegistry; a release for another TeeRegistry needs a new fleet ID.
  const otherRelease = publicRelease({ teeRegistry: `0x${'8'.repeat(40)}` });
  const otherStage = writeStage(path.join(directory, 'other-registry'), otherRelease);
  const other = invoke('publish_imported_tee_release', otherStage, writeCheck(directory, otherRelease), receipt,
    'test-bucket');
  assert.equal(other.status, 0, other.stderr);
  env.TEE_HOST_REFERENCE = other.stdout;
  assert.match(invoke('prepare_fleet', 'services', 'flt-sky', output, 'test-bucket', '1').stderr,
    /teeRegistry is fixed for flt-sky; a new value needs a new fleet ID/);
});
