import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, keccak256, toHex } from 'viem';

import type { BridgeReceipt } from '../bridge/bridge_receipt.js';
import type { HostRelease } from '../tee/host_release.js';
import {
  checkPublicTeeStage, discoveryPath, publicTeeRelease, requireSingleApprovedPcr0, verifyPublicTeePortal,
} from '../tee/public_artifacts.js';
import { chain, fakeAws, l2, portal, token } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const eif = Buffer.from('one approved EIF');
const runtime = Buffer.from('host runtime');
const proxy = Buffer.from('proxy bundle');
const tokenArtifact = Buffer.from('{"name":"OxideToken"}\n');
const ref = (bytes: Buffer) => ({ path: `ignored/${digest(bytes)}`, sha256: digest(bytes) });

function fixture() {
  const host = {
    environment: 'dev', hostReleaseId: 'enc-123456789abc', sourceCommit: 'a'.repeat(40),
    dockerImageId: `sha256:${'b'.repeat(64)}`,
    builder: { nitroCli: '1.5.0' },
    requires: { bridge: { kind: 'bridge', id: 'brg-dev', pin: 'identity',
      anchorSha256: 'c'.repeat(64), ref: { path: 'ignored/bridge', sha256: 'd'.repeat(64) } } },
    bridgeContext: { PORTAL_ADDRESS: portal, L1_CHAIN_ID: String(chain.chainId),
      L2_TOKEN_ADDRESS: token, ROLLUP_VERSION: l2.rollupVersion },
    eif: ref(eif), hostRuntimeBundle: ref(runtime), proxyBundle: ref(proxy),
    measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
  } as HostRelease;
  const bridge = {
    environment: 'dev', id: 'brg-dev', l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash, portal, rollup: l2.rollup,
    rollupVersion: l2.rollupVersion, token,
    portalDeployment: { blockNumber: '123', codeHash: `0x${'d'.repeat(64)}` },
    l2Artifact: { ...ref(tokenArtifact), classId: `0x${'e'.repeat(64)}` },
  } as BridgeReceipt;
  return { host, bridge };
}

test('the public release has no source environment or private catalog path', () => {
  const { host, bridge } = fixture();
  const first = publicTeeRelease(host, bridge);
  const second = publicTeeRelease({ ...host, environment: 'sky-staging', hostReleaseId: 'enc-different' },
    { ...bridge, environment: 'sky-staging', id: 'brg-sky' });
  assert.deepEqual(first.manifestBytes, second.manifestBytes);
  assert.deepEqual(first.discoveryBytes, second.discoveryBytes);
  assert.equal(first.manifest.artifacts.eif.path, `tee/v1/blobs/${digest(eif)}`);
  assert.equal(first.discovery.manifest.path, `tee/v1/releases/${digest(first.manifestBytes)}.json`);
  assert.equal(discoveryPath(first.discovery),
    `tee/v1/bridges/${chain.chainId}/${portal.toLowerCase()}/release.json`);
  assert.doesNotMatch(first.manifestBytes.toString(), /oxide-poc\/dev|sky-staging|sha256\//);
});

test('one Portal may have repeated approval events only for its one PCR0', () => {
  const expected = `0x${'1'.repeat(64)}`;
  requireSingleApprovedPcr0([expected, expected.toUpperCase().replace(/^0X/, '0x')], expected);
  assert.throws(() => requireSingleApprovedPcr0([], expected), /no PCR0 approval event/);
  assert.throws(() => requireSingleApprovedPcr0([expected, `0x${'2'.repeat(64)}`], expected),
    /approved another PCR0/);
});

test('Portal verification checks the renounced owner and all approval events', async t => {
  const { bridge } = fixture();
  const code = '0x6000';
  bridge.portalDeployment.codeHash = keccak256(code);
  const approvedHash = `0x${'1'.repeat(64)}` as const;
  const otherHash = `0x${'2'.repeat(64)}` as const;
  const eventTopic = keccak256(toHex('TEEPcr0Approved(bytes32)'));
  let approvalHashes = [approvedHash];
  let owner = `0x${'0'.repeat(40)}`;
  const selector = (signature: string) => keccak256(toHex(signature)).slice(0, 10);
  const zeroWord = `0x${'0'.repeat(64)}`;
  const oneWord = `0x${'0'.repeat(63)}1`;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      id: number; method: string; params: unknown[];
    };
    const callData = body.method === 'eth_call'
      ? String((body.params[0] as { data: string }).data).slice(0, 10) : '';
    let result: unknown;
    if (body.method === 'eth_chainId') result = toHex(chain.chainId);
    else if (body.method === 'eth_getBlockByNumber') result = body.params[0] === 'finalized'
      ? { hash: `0x${'3'.repeat(64)}`, number: '0x7b' }
      : { hash: chain.genesisHash, number: '0x0' };
    else if (body.method === 'eth_getCode') result = code;
    else if (body.method === 'eth_call') {
      const results: Record<string, string> = {
        [selector('owner()')]: encodeAbiParameters([{ type: 'address' }], [owner as `0x${string}`]),
        [selector('ROLLUP()')]: encodeAbiParameters([{ type: 'address' }], [l2.rollup as `0x${string}`]),
        [selector('ROLLUP_VERSION()')]: encodeAbiParameters([{ type: 'uint256' }], [BigInt(l2.rollupVersion)]),
        [selector('$initialized()')]: oneWord,
        [selector('$l2Portal()')]: token,
        [selector('$approvedTeePcr0(bytes32)')]: oneWord,
      };
      result = results[callData];
      if (!result) result = zeroWord;
    } else if (body.method === 'eth_getLogs') {
      result = approvalHashes.map((hash, index) => ({
        address: portal, topics: [eventTopic, hash], data: '0x', blockNumber: '0x7b',
        blockHash: `0x${'3'.repeat(64)}`, transactionHash: `0x${String(index + 1).padStart(64, '0')}`,
        transactionIndex: '0x0', logIndex: toHex(index), removed: false,
      }));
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
  await verifyPublicTeePortal(bridge, approvedHash, url);
  approvalHashes = [approvedHash, otherHash];
  await assert.rejects(verifyPublicTeePortal(bridge, approvedHash, url), /approved another PCR0/);
  approvalHashes = [approvedHash];
  owner = `0x${'5'.repeat(40)}`;
  await assert.rejects(verifyPublicTeePortal(bridge, approvedHash, url), /ownership has not been renounced/);
});

test('public publication is idempotent and refuses a different Portal release', t => {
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
  const { host, bridge } = fixture();
  const release = publicTeeRelease(host, bridge);
  writeFileSync(path.join(stage, 'manifest.json'), release.manifestBytes);
  writeFileSync(path.join(stage, 'release.json'), release.discoveryBytes);
  for (const bytes of [eif, runtime, proxy, tokenArtifact]) {
    writeFileSync(path.join(stage, 'blobs', digest(bytes)), bytes);
  }
  const invoke = () => spawnSync(process.execPath,
    [cli, 'publish_public_tee_artifacts', stage, 'public-bucket', 'eu-west-2', '123456789012'],
    { env: { ...process.env, ...catalog.env }, encoding: 'utf8' });
  const first = invoke();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).manifest, release.discovery.manifest);
  assert.equal(catalog.keys().length, 6);
  const repeat = invoke();
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(catalog.keys().length, 6);

  const altered = Buffer.from('tampered EIF');
  writeFileSync(path.join(stage, 'blobs', digest(eif)), altered);
  assert.throws(() => checkPublicTeeStage(stage), /staged oxide.eif SHA256 mismatch/);
  writeFileSync(path.join(stage, 'blobs', digest(eif)), eif);

  catalog.overwrite(discoveryPath(release.discovery), Buffer.from('{"wrong":"release"}\n'));
  const conflict = invoke();
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Portal release document already names another release/);
  assert.deepEqual(readFileSync(path.join(stage, 'manifest.json')), release.manifestBytes);
});
