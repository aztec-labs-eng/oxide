import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fakeAws } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const fakeGit = `#!/usr/bin/env node
if (process.argv[2] === 'rev-parse') console.log('a'.repeat(40));
else if (process.argv[2] !== 'status') process.exit(2);
`;
test('host publisher combines artifacts once and reuses the same catalog record', t => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-host-release-test-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const bin = path.join(temporary, 'bin');
  const release = path.join(temporary, 'tee-release');
  const build = path.join(temporary, 'enclave-release/first');
  const catalog = fakeAws(temporary);
  mkdirSync(release);
  mkdirSync(build, { recursive: true });
  writeFileSync(path.join(bin, 'git'), fakeGit, { mode: 0o755 });
  const commit = 'a'.repeat(40);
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
  writeFileSync(
    path.join(build, 'measurements.json'),
    JSON.stringify({
      PCR0: 'A'.repeat(96),
      PCR1: 'B'.repeat(96),
      PCR2: 'C'.repeat(96),
    }),
  );
  writeFileSync(path.join(release, 'enclave-id'), 'enc-0123456789ab');
  writeFileSync(path.join(release, 'eif-ref.json'), JSON.stringify(artifact('eif', 'oxide.eif', eif)));
  writeFileSync(
    path.join(release, 'bundle-receipt.json'),
    JSON.stringify({
      sourceCommit: commit,
      hostRuntimeBundle: artifact('runtime', 'host-runtime.tar.gz', runtime),
      proxyBundle: artifact('proxy', 'proxy.bundle', proxy),
    }),
  );
  const env = { ...process.env, ...catalog.env };
  const publish = () =>
    spawnSync(process.execPath, [cli, 'publish_host_release', release, 'test-bucket'], { env, encoding: 'utf8' });
  const first = publish();
  assert.equal(first.status, 0, first.stderr);
  const ref = JSON.parse(first.stdout);
  const host = JSON.parse(readFileSync(path.join(release, 'host-release.json'), 'utf8'));
  // A host release serves any bridge: it names none.
  for (const field of ['requires', 'bridge', 'bridgeContext', 'publicRelease']) assert.equal(field in host, false, field);
  assert.equal('amiId' in host, false);
  assert.equal(host.eif.sha256, hash(eif));
  assert.deepEqual(JSON.parse(publish().stdout), ref);

  // A rebuild of the same enclave and bundles from another commit, whose EIF metadata differs, reuses the release.
  const find = () =>
    spawnSync(process.execPath, [cli, 'find_host_release', release, 'test-bucket'], { env, encoding: 'utf8' });
  writeFileSync(path.join(build, 'oxide.eif'), Buffer.from('EIF bytes built later'));
  writeFileSync(path.join(release, 'eif-ref.json'), JSON.stringify(artifact('eif', 'oxide.eif', Buffer.from('other'))));
  const found = find();
  assert.equal(found.status, 0, found.stderr);
  assert.deepEqual(JSON.parse(found.stdout), ref);
  assert.deepEqual(JSON.parse(publish().stdout), ref);

  // The same ID with another enclave is refused rather than reused.
  const measurements = path.join(build, 'measurements.json');
  const original = readFileSync(measurements, 'utf8');
  writeFileSync(measurements, JSON.stringify({ ...JSON.parse(original), PCR0: 'D'.repeat(96) }));
  const collision = find();
  assert.notEqual(collision.status, 0);
  assert.match(collision.stderr, /published host release measures another enclave/);
  writeFileSync(measurements, original);

  // A release ID that is not published yet finds nothing.
  writeFileSync(path.join(release, 'enclave-id'), 'enc-ba9876543210');
  const missing = find();
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout.trim(), '');
  writeFileSync(path.join(release, 'enclave-id'), 'enc-0123456789ab');

  // A record of an enclave built for one bridge is refused, whatever its ID.
  writeFileSync(path.join(release, 'enclave-id'), 'enc-111111111111');
  const legacy = catalog.add('deployments/host/enc-111111111111', {
    ...host,
    hostReleaseId: 'enc-111111111111',
    bridgeContext: {},
  });
  catalog.setCurrent('deployments/host/enc-111111111111', legacy);
  const refused = find();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /host release was built for one bridge/);
});
