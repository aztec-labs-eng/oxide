import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const generator = fileURLToPath(new URL('../cli.js', import.meta.url));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const fakeGit = `#!/usr/bin/env node
if (process.argv[2] === 'rev-parse') console.log(process.env.FAKE_COMMIT);
else if (process.argv[2] !== 'status') process.exit(2);
`;

const fakeAws = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 's3api' || args[args.indexOf('--region') + 1] !== 'eu-west-2') process.exit(2);
const key = args[args.indexOf('--key') + 1];
const lock = key?.startsWith('deployments/dev/enclave/');
const uploaded = process.env.FAKE_AWS_UPLOAD;
if (args[1] === 'put-object') {
  if (!lock || existsSync(uploaded)) {
    console.error('PreconditionFailed');
    process.exit(1);
  }
  const bytes = readFileSync(args[args.indexOf('--body') + 1]);
  const checksum = createHash('sha256').update(bytes).digest('base64');
  if (args[args.indexOf('--checksum-sha256') + 1] !== checksum) process.exit(5);
  writeFileSync(uploaded, bytes);
  console.log(JSON.stringify({ VersionId: 'lock-v1' }));
} else if (args[1] === 'head-object') {
  if (lock) {
    if (!existsSync(uploaded)) process.exit(6);
    const checksum = createHash('sha256').update(readFileSync(uploaded)).digest('base64');
    console.log(JSON.stringify({ VersionId: 'lock-v1', ChecksumSHA256: checksum }));
  } else console.log(JSON.stringify({ VersionId: 'v1' }));
} else if (args[1] === 'get-object') {
  const version = args[args.indexOf('--version-id') + 1];
  const objects = JSON.parse(process.env.FAKE_AWS_OBJECTS);
  const bytes = lock ? (existsSync(uploaded) ? readFileSync(uploaded) : undefined) :
    (objects[key] ? Buffer.from(objects[key], 'base64') : undefined);
  const expectedVersion = lock ? 'lock-v1' : 'v1';
  if (version !== expectedVersion || !bytes) process.exit(3);
  writeFileSync(args[args.indexOf('--version-id') + 2], bytes);
  console.log(JSON.stringify({ VersionId: expectedVersion }));
} else process.exit(4);
`;

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-lock-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'bin'));
  writeFileSync(path.join(root, 'bin', 'aws'), fakeAws, { mode: 0o755 });
  writeFileSync(path.join(root, 'bin', 'git'), fakeGit, { mode: 0o755 });

  const commit = 'a'.repeat(40);
  const eifSha = 'b'.repeat(64);
  const manifestKey = `artifacts/enclave/${commit}/${eifSha}/release.json`;
  const manifestBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    sourceCommit: commit,
    eifSha256: eifSha,
    eifObjectKey: manifestKey.replace(/release\.json$/, 'oxide.eif'),
    measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
    bridgeContext: {
      PORTAL_ADDRESS: `0x${'1'.repeat(40)}`,
      L1_CHAIN_ID: '1',
      L2_TOKEN_ADDRESS: `0x${'2'.repeat(64)}`,
      ROLLUP_VERSION: '0',
    },
  }));
  const objects: Record<string, Buffer> = {
    [manifestKey]: manifestBytes,
    'artifacts/tee-host/runtime': Buffer.from('host runtime bytes'),
    'artifacts/tee-host/proxy': Buffer.from('proxy bytes'),
  };
  const ref = (key: string) => ({ bucket: 'test-bucket', key, versionId: 'v1', sha256: hash(objects[key]!) });
  const receipt = path.join(root, 'bundles.json');
  const output = path.join(root, 'candidate.json');
  const upload = path.join(root, 'uploaded-lock.json');
  const receiptValue = {
    sourceCommit: commit,
    hostRuntimeBundle: ref('artifacts/tee-host/runtime'),
    proxyBundle: ref('artifacts/tee-host/proxy'),
  };
  let headCommit = commit;
  const run = (...extra: string[]) => {
    writeFileSync(receipt, JSON.stringify(receiptValue));
    const expectedSha = extra.includes('--expected-manifest-sha256') ? [] :
      ['--expected-manifest-sha256', hash(manifestBytes)];
    return spawnSync(process.execPath, [generator, 'prepare_lock',
      '--enclave-id', 'enc-dev-test-001',
      '--environment', 'dev',
      '--manifest-uri', `s3://test-bucket/${manifestKey}`,
      ...expectedSha,
      '--bundle-receipt', receipt,
      '--ami-id', 'ami-1234abcd',
      '--output', output,
      ...extra,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
        FAKE_AWS_OBJECTS: JSON.stringify(Object.fromEntries(
          Object.entries(objects).map(([key, bytes]) => [key, bytes.toString('base64')]),
        )),
        FAKE_AWS_UPLOAD: upload,
        FAKE_COMMIT: headCommit,
      },
    });
  };
  return { manifestBytes, manifestKey, objects, output, upload, receiptValue, ref, run,
    publishExisting() {
      return spawnSync(process.execPath, [generator, 'publish_tee_lock', output, 'test-bucket'], {
        encoding: 'utf8',
        env: { ...process.env,
          PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
          FAKE_AWS_OBJECTS: JSON.stringify(Object.fromEntries(
            Object.entries(objects).map(([key, bytes]) => [key, bytes.toString('base64')]),
          )),
          FAKE_AWS_UPLOAD: upload, FAKE_COMMIT: headCommit,
        },
      });
    },
    setHeadCommit(value: string) { headCommit = value; } };
}

test('writes exact verified references without copying manifest fields', t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(readFileSync(f.output, 'utf8'));
  assert.deepEqual(lock.manifest, f.ref(f.manifestKey));
  assert.deepEqual(lock.hostRuntimeBundle, f.ref('artifacts/tee-host/runtime'));
  assert.deepEqual(lock.proxyBundle, f.ref('artifacts/tee-host/proxy'));
  assert.equal(lock.amiId, 'ami-1234abcd');
  assert.equal('measurements' in lock, false);
  assert.equal('bridgeContext' in lock, false);
  assert.notEqual(f.run().status, 0, 'an existing candidate must not be overwritten');
});

test('rejects changed bundle bytes before writing a lock', t => {
  const f = fixture(t);
  f.objects['artifacts/tee-host/proxy'] = Buffer.from('changed proxy');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /proxyBundle S3 bytes differ/);
  assert.throws(() => readFileSync(f.output));
});

test('rejects a manifest that differs from the independent build hash', t => {
  const f = fixture(t);
  const result = f.run('--expected-manifest-sha256', '0'.repeat(64));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /published manifest differs/);
  assert.throws(() => readFileSync(f.output));
});

test('rejects bundles published from a different source commit', t => {
  const f = fixture(t);
  f.receiptValue.sourceCommit = 'c'.repeat(40);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bundle receipt source commit differs/);
  assert.throws(() => readFileSync(f.output));
});

test('rejects a manifest built from a different checkout commit', t => {
  const f = fixture(t);
  f.setHeadCommit('c'.repeat(40));
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /release.json source commit differs from HEAD/);
  assert.throws(() => readFileSync(f.output));
});

test('optionally publishes the verified lock and returns an exact S3 reference', t => {
  const f = fixture(t);
  const result = f.run('--publish-lock');
  assert.equal(result.status, 0, result.stderr);
  const ref = JSON.parse(result.stdout);
  const bytes = readFileSync(f.output);
  assert.deepEqual(readFileSync(f.upload), bytes);
  assert.deepEqual(ref, {
    bucket: 'test-bucket',
    key: `deployments/dev/enclave/enc-dev-test-001/locks/${hash(bytes)}.json`,
    versionId: 'lock-v1',
    sha256: hash(bytes),
  });
  const republish = f.publishExisting();
  assert.equal(republish.status, 0, republish.stderr);
  assert.deepEqual(JSON.parse(republish.stdout), ref);
});
