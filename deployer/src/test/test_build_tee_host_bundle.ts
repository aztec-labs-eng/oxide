import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';
import { buildHostBundle } from '../tee/build_tee_host_bundle.js';

const expectedFiles = [
  { name: 'bin/boot-tee', mode: 0o755 },
  { name: 'systemd/oxide-tee-host.service', mode: 0o644 },
  { name: 'systemd/oxide-tee-enclave.service', mode: 0o644 },
  { name: 'systemd/oxide-tee-vsock-bridge.service', mode: 0o644 },
  { name: 'systemd/oxide-tee-proxy.service', mode: 0o644 },
];

test('host bundle is repeatable and extracts to the five expected files', async t => {
  const temporaryDir = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-host-test-'));
  t.after(() => rmSync(temporaryDir, { recursive: true, force: true }));
  const first = path.join(temporaryDir, 'first.tar.gz');
  const second = path.join(temporaryDir, 'second.tar.gz');
  const extracted = path.join(temporaryDir, 'extracted');

  await buildHostBundle([first]);
  await buildHostBundle([second]);
  assert.deepEqual(readFileSync(first), readFileSync(second));

  const listed = execFileSync('tar', ['-tzf', first], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(
    listed,
    expectedFiles.map(({ name }) => name),
  );

  mkdirSync(extracted);
  execFileSync('tar', ['-xzf', first, '-C', extracted]);
  for (const { name, mode } of expectedFiles) {
    const unpacked = path.join(extracted, name);
    assert.deepEqual(readFileSync(unpacked), readFileSync(path.join(root, 'tee-host', name)));
    assert.equal(statSync(unpacked).mode & 0o777, mode, name);
    assert.equal(statSync(unpacked).mtimeMs, 0, name);
  }
});
