import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const fakeGit = `#!/usr/bin/env node
if (process.argv[2] === 'rev-parse') console.log('a'.repeat(40));
else if (process.argv[2] !== 'status') process.exit(2);
`;
const fakeAws = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const key = value('--key');
const file = process.env.FAKE_OBJECTS;
const objects = JSON.parse(readFileSync(file, 'utf8'));
const bytes = objects[key] && Buffer.from(objects[key], 'base64');
if (args[0] !== 's3api') process.exit(2);
if (args[1] === 'get-object') {
  if (!bytes) process.exit(3);
  writeFileSync(args[args.indexOf('--key') + 2], bytes);
  console.log('{}');
} else if (args[1] === 'put-object') {
  if (bytes) { console.error('PreconditionFailed'); process.exit(1); }
  objects[key] = readFileSync(value('--body')).toString('base64');
  writeFileSync(file, JSON.stringify(objects));
  console.log('{}');
} else if (args[1] === 'head-object') {
  if (!bytes) process.exit(4);
  console.log(JSON.stringify({ ChecksumSHA256: createHash('sha256').update(bytes).digest('base64') }));
} else process.exit(2);
`;

test('host publisher combines artifacts once and reuses the same catalog record', t => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-host-release-test-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const bin = path.join(temporary, 'bin');
  const release = path.join(temporary, 'tee-release');
  const build = path.join(temporary, 'enclave-release/first');
  mkdirSync(bin);
  mkdirSync(release);
  mkdirSync(build, { recursive: true });
  writeFileSync(path.join(bin, 'git'), fakeGit, { mode: 0o755 });
  writeFileSync(path.join(bin, 'aws'), fakeAws, { mode: 0o755 });
  const commit = 'a'.repeat(40);
  const coreBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, stage: 'core', environment: 'dev',
    bridgeId: 'brg-dev-test', portal: `0x${'1'.repeat(40)}`, token: `0x${'2'.repeat(64)}`,
    l1ChainId: 1, rollupVersion: '0' }));
  const coreSha = hash(coreBytes);
  const core = { path: `oxide-poc/dev/deployments/bridge/brg-dev-test/${coreSha}.json`, sha256: coreSha };
  const objectsFile = path.join(temporary, 'objects.json');
  writeFileSync(objectsFile, JSON.stringify({ [core.path]: coreBytes.toString('base64') }));
  const artifact = (kind: string, name: string, bytes: Buffer) => {
    const digest = hash(bytes);
    return { path: `oxide-poc/dev/artifacts/host/${kind}/${digest}/${name}`, sha256: digest };
  };
  const eif = Buffer.from('EIF bytes');
  const runtime = Buffer.from('runtime bytes');
  const proxy = Buffer.from('proxy bytes');
  writeFileSync(path.join(build, 'oxide.eif'), eif);
  writeFileSync(path.join(release, 'host-runtime.tar.gz'), runtime);
  writeFileSync(path.join(release, 'proxy.bundle'), proxy);
  writeFileSync(path.join(build, 'source.commit'), commit);
  writeFileSync(path.join(build, 'builder.json'), '{}');
  writeFileSync(path.join(build, 'image.id'), `sha256:${'b'.repeat(64)}`);
  writeFileSync(path.join(build, 'measurements.json'), JSON.stringify({
    PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96),
  }));
  writeFileSync(path.join(build, 'context.json'), JSON.stringify({
    PORTAL_ADDRESS: `0x${'1'.repeat(40)}`, L1_CHAIN_ID: '1',
    L2_TOKEN_ADDRESS: `0x${'2'.repeat(64)}`, ROLLUP_VERSION: '0',
  }));
  writeFileSync(path.join(release, 'enclave-id'), 'enc-dev-test-001');
  writeFileSync(path.join(release, 'core-ref.json'), JSON.stringify(core));
  writeFileSync(path.join(release, 'eif-ref.json'), JSON.stringify(artifact('eif', 'oxide.eif', eif)));
  writeFileSync(path.join(release, 'bundle-receipt.json'), JSON.stringify({ sourceCommit: commit,
    hostRuntimeBundle: artifact('runtime', 'host-runtime.tar.gz', runtime),
    proxyBundle: artifact('proxy', 'proxy.bundle', proxy),
  }));
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, FAKE_OBJECTS: objectsFile };
  const publish = () => spawnSync(process.execPath, [cli, 'publish_host_release', release, 'test-bucket'],
    { env, encoding: 'utf8' });
  const first = publish();
  assert.equal(first.status, 0, first.stderr);
  const ref = JSON.parse(first.stdout);
  const host = JSON.parse(readFileSync(path.join(release, 'host-release.json'), 'utf8'));
  assert.deepEqual(host.core, core);
  assert.equal('amiId' in host, false);
  assert.equal(host.eif.sha256, hash(eif));
  assert.deepEqual(JSON.parse(publish().stdout), ref);

  writeFileSync(path.join(build, 'context.json'), JSON.stringify({
    ...host.bridgeContext, PORTAL_ADDRESS: `0x${'9'.repeat(40)}`,
  }));
  const mismatch = publish();
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /host Portal differs from core receipt/);
});
