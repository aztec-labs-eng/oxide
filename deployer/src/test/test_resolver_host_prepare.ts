import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(new URL('../../../infra/resolver/runtime/templates/watcher-prepare.mjs', import.meta.url));
const { prepare } = await import(modulePath) as { prepare: (options: Record<string, unknown>) => void };

test('watcher prepare writes the released image and environment from the release parameter', t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'resolver-host-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bootstrapPath = path.join(work, 'bootstrap.json');
  const runtimeDir = path.join(work, 'runtime');
  writeFileSync(bootstrapPath, JSON.stringify({ region: 'eu-west-2', release_parameter: '/release' }));
  const release = {
    image_uri: `test.amazonaws.com/oxide@sha256:${'a'.repeat(64)}`,
    watcher_env: { AWS_REGION: 'eu-west-2', OXIDE_RESOLVER_MODE: 'watcher', OXIDE_RESOLVER_POLL_INTERVAL_MS: '10000' },
  };
  const run = (_name: string, args: string[]) => {
    assert.ok(args.includes('/release'));
    return Buffer.from(JSON.stringify({ Parameter: { Value: JSON.stringify(release) } }));
  };
  const options = { bootstrapPath, runtimeDir, dataDir: work, run, isMount: () => true };
  prepare(options);
  assert.equal(readFileSync(path.join(runtimeDir, 'image-uri'), 'utf8'), `${release.image_uri}\n`);
  assert.equal(
    readFileSync(path.join(runtimeDir, 'resolver.env'), 'utf8'),
    'AWS_REGION=eu-west-2\nOXIDE_RESOLVER_MODE=watcher\nOXIDE_RESOLVER_POLL_INTERVAL_MS=10000\n',
  );
  assert.throws(() => prepare({ ...options, isMount: () => false }), /not mounted/);
  release.watcher_env.OXIDE_RESOLVER_MODE = 'watcher\nOXIDE_RESOLVER_MODE=gateway';
  assert.throws(() => prepare(options), /invalid value/);
  release.image_uri = 'test.amazonaws.com/oxide:latest';
  assert.throws(() => prepare(options), /pinned by SHA-256 digest/);
});
