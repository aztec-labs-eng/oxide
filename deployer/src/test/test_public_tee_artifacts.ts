import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, keccak256, toHex } from 'viem';

import type { HostRelease } from '../tee/host_release.js';
import {
  type RegistryFacts,
  checkPublicTeeStage,
  discoveryPath,
  pcr0Hash,
  publicTeeRelease,
  verifyPublicTeeRegistry,
} from '../tee/public_artifacts.js';
import { chain, fakeAws, l2 } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const eif = Buffer.from('one accepted EIF');
const runtime = Buffer.from('host runtime');
const proxy = Buffer.from('proxy bundle');
const ref = (bytes: Buffer) => ({ path: `ignored/${digest(bytes)}`, sha256: digest(bytes) });
const teeRegistry = `0x${'7'.repeat(40)}`;

function fixture() {
  const host = {
    environment: 'dev', hostReleaseId: 'enc-123456789abc', sourceCommit: 'a'.repeat(40),
    dockerImageId: `sha256:${'b'.repeat(64)}`,
    builder: { nitroCli: '1.5.0' },
    eif: ref(eif), hostRuntimeBundle: ref(runtime), proxyBundle: ref(proxy),
    measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
  } as HostRelease;
  const registry: RegistryFacts = {
    l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash.toLowerCase(), address: teeRegistry,
    rollup: l2.rollup.toLowerCase(), rollupVersion: l2.rollupVersion, pcr0Hash: pcr0Hash(host.measurements.PCR0),
    deployment: { blockNumber: '123', codeHash: `0x${'d'.repeat(64)}` },
  };
  return { host, registry };
}

test('the public release has no source environment or private catalog path', () => {
  const { host, registry } = fixture();
  const first = publicTeeRelease(host, registry);
  const second = publicTeeRelease({ ...host, environment: 'sky-staging', hostReleaseId: 'enc-different' }, registry);
  assert.deepEqual(first.manifestBytes, second.manifestBytes);
  assert.deepEqual(first.discoveryBytes, second.discoveryBytes);
  assert.equal(first.manifest.artifacts.eif.path, `tee/v1/blobs/${digest(eif)}`);
  assert.equal(first.discovery.manifest.path, `tee/v1/releases/${digest(first.manifestBytes)}.json`);
  assert.equal(discoveryPath(first.discovery), `tee/v1/registries/${chain.chainId}/${teeRegistry}/release.json`);
  assert.doesNotMatch(first.manifestBytes.toString(), /oxide-poc\/dev|sky-staging|sha256\//);
});

test('a release is published only for the TeeRegistry of its PCR0, and never for a debug enclave', () => {
  const { host, registry } = fixture();
  assert.throws(() => publicTeeRelease({ ...host, measurements: { ...host.measurements, PCR0: 'D'.repeat(96) } },
    registry), /PCR0 differs from the TeeRegistry PCR0/);
  assert.throws(() => pcr0Hash('0'.repeat(96)), /debug-mode PCR0/);
});

test('TeeRegistry verification checks the deployed code, PCR0 hash and rollup version', async t => {
  const { registry } = fixture();
  const code = '0x6000';
  registry.deployment.codeHash = keccak256(code);
  let registryPcr0Hash = registry.pcr0Hash;
  const selector = (signature: string) => keccak256(toHex(signature)).slice(0, 10);
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string; params: unknown[] };
    const callData = body.method === 'eth_call'
      ? String((body.params[0] as { data: string }).data).slice(0, 10) : '';
    let result: unknown;
    if (body.method === 'eth_chainId') result = toHex(chain.chainId);
    else if (body.method === 'eth_getBlockByNumber') result = body.params[0] === 'finalized'
      ? { hash: `0x${'3'.repeat(64)}`, number: '0x7b' }
      : { hash: chain.genesisHash, number: '0x0' };
    else if (body.method === 'eth_getCode') result = code;
    else if (body.method === 'eth_call') {
      result = {
        [selector('PCR0_HASH()')]: registryPcr0Hash,
        [selector('ROLLUP_VERSION()')]: encodeAbiParameters([{ type: 'uint256' }], [BigInt(l2.rollupVersion)]),
      }[callData] ?? `0x${'0'.repeat(64)}`;
    } else result = null;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  await verifyPublicTeeRegistry(registry, url);
  registryPcr0Hash = `0x${'2'.repeat(64)}`;
  await assert.rejects(verifyPublicTeeRegistry(registry, url), /PCR0 hash differs from the release/);
  registryPcr0Hash = registry.pcr0Hash;
  await assert.rejects(verifyPublicTeeRegistry({ ...registry, deployment: { ...registry.deployment,
    codeHash: `0x${'e'.repeat(64)}` } }, url), /code differs from its deployment proof/);
  await assert.rejects(verifyPublicTeeRegistry({ ...registry, deployment: { ...registry.deployment,
    blockNumber: '124' } }, url), /deployment is not finalized/);
});

test('public publication is idempotent and refuses a different TeeRegistry release', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-public-tee-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalog = fakeAws(directory);
  const bin = path.join(directory, 'bin');
  renameSync(path.join(bin, 'aws'), path.join(bin, 'aws-real'));
  writeFileSync(path.join(bin, 'aws'), `#!/bin/sh
if [ "$1" = sts ]; then printf '123456789012\\n'; exit 0; fi
exec "$(dirname "$0")/aws-real" "$@"
`, { mode: 0o755 });
  const stage = path.join(directory, 'stage');
  mkdirSync(path.join(stage, 'blobs'), { recursive: true });
  const { host, registry } = fixture();
  const release = publicTeeRelease(host, registry);
  writeFileSync(path.join(stage, 'manifest.json'), release.manifestBytes);
  writeFileSync(path.join(stage, 'release.json'), release.discoveryBytes);
  for (const bytes of [eif, runtime, proxy]) {
    writeFileSync(path.join(stage, 'blobs', digest(bytes)), bytes);
  }
  const invoke = () => spawnSync(process.execPath,
    [cli, 'publish_public_tee_artifacts', stage, 'public-bucket', 'eu-west-2', '123456789012'],
    { env: { ...process.env, ...catalog.env }, encoding: 'utf8' });
  const first = invoke();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).manifest, release.discovery.manifest);
  assert.equal(catalog.keys().length, 5);
  const repeat = invoke();
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(catalog.keys().length, 5);

  const altered = Buffer.from('tampered EIF');
  writeFileSync(path.join(stage, 'blobs', digest(eif)), altered);
  assert.throws(() => checkPublicTeeStage(stage), /staged oxide.eif SHA256 mismatch/);
  writeFileSync(path.join(stage, 'blobs', digest(eif)), eif);

  catalog.overwrite(discoveryPath(release.discovery), Buffer.from('{"wrong":"release"}\n'));
  const conflict = invoke();
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /TeeRegistry release document already names another release/);
  assert.deepEqual(readFileSync(path.join(stage, 'manifest.json')), release.manifestBytes);
});
