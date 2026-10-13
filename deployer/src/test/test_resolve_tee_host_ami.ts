import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const resolver = fileURLToPath(new URL('../cli.js', import.meta.url));
const fakeAmi = 'ami-0123456789abcdef0';

function run(args: string[] = [], overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oxide-ami-test-'));
  writeFileSync(
    path.join(dir, 'aws'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'sts') {
  console.log(JSON.stringify({Account: process.env.FAKE_ACCOUNT || '537528034684'}));
} else if (args[0] === 'ssm') {
  if (process.env.FAKE_SSM_FAIL) process.exit(2);
  console.log(JSON.stringify({Parameter: {Value: process.env.FAKE_SSM_AMI || '${fakeAmi}'}}));
} else if (args[0] === 'ec2') {
  console.log(JSON.stringify({Images: [{ImageId: args[3], OwnerId: process.env.FAKE_OWNER || '537528034684',
    State: 'available', Architecture: 'x86_64', VirtualizationType: 'hvm',
    ImageType: 'machine', RootDeviceType: 'ebs', Public: false}]}));
} else {
  process.exit(2);
}
`,
    { mode: 0o755 },
  );
  try {
    return spawnSync(process.execPath, [resolver, 'resolve_tee_host_ami', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TARGET_ENVIRONMENT: 'dev', ...overrides },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('reads the shared SSM AMI and validates its owner and platform', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${fakeAmi}\n`);
});

test('accepts a reviewed historical AMI override', () => {
  const result = run(['--ami-id', fakeAmi], { FAKE_SSM_FAIL: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${fakeAmi}\n`);
});

test('rejects a foreign AMI', () => {
  const result = run([], { FAKE_OWNER: '111122223333' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an available private x86_64 host image/);
});

test('rejects credentials for another account', () => {
  const result = run([], { FAKE_ACCOUNT: '111122223333' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected 537528034684 for dev/);
});
