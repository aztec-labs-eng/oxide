import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../cli.js', import.meta.url));
const fakeAws = `#!/usr/bin/env bash
if [[ \${FAKE_REQUIRE_NO_PROFILE:-} == 1 && -n \${AWS_PROFILE:-} ]]; then
  echo 'Unexpected AWS profile with ambient credentials' >&2
  exit 2
fi
case "$1 $2" in
  'sts get-caller-identity') echo '{"Account":"537528034684"}' ;;
  'ssm get-parameter') echo ParameterNotFound >&2; exit 254 ;;
  'ssm put-parameter')
    shift 2
    while [[ $# -gt 0 ]]; do
      case $1 in
        --name) name=$2; shift 2 ;;
        --type) type=$2; shift 2 ;;
        --value) value=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    jq -nc --arg name "$name" --arg type "$type" --arg value "$value" \
      '{name:$name,type:$type,value:$value}' >> "$FAKE_LOG"
    echo '{}' ;;
  'secretsmanager describe-secret') echo '{"Name":"container"}' ;;
  'secretsmanager get-secret-value')
    case "$*" in
      *'/db-app '*|*'/name-owner-keystore '*|*'/bridge-claim-fpc-password '*)
        echo ResourceNotFoundException >&2; exit 254 ;;
      *) echo '{"SecretString":"existing"}' ;;
    esac ;;
  'secretsmanager put-secret-value')
    shift 2
    while [[ $# -gt 0 ]]; do
      case $1 in
        --secret-id) name=$2; shift 2 ;;
        --secret-string) file=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    cp "$(printf '%s' "$file" | sed 's#^file://##')" "$FAKE_WRITTEN"
    printf '%s\n' "$name" >> "$FAKE_LOG"
    echo '{}' ;;
  *) exit 2 ;;
esac
`;

test('greenfield seeder writes public vars only to SSM and a unit JSON credential only to Secrets Manager', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-env-v2-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const log = path.join(directory, 'writes');
    const written = path.join(directory, 'secret');
    const env = {
      PATH: `${directory}:${process.env.PATH}`,
      HOME: directory,
      FAKE_LOG: log,
      FAKE_WRITTEN: written,
      FAKE_REQUIRE_NO_PROFILE: '1',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'fakefakefakefakefakefakefakefakefakefake',
      L1_DEPLOYERS: '0x1111111111111111111111111111111111111111',
      AZTEC_NODE_URL: 'https://node.invalid',
      PORTAL_OWNER: '0x2222222222222222222222222222222222222222',
      BRIDGE_MAX_SPEND_WEI: '100',
      NAME_MAX_SPEND_WEI: '200',
      RESOLVER_SDN_URL: 'https://sdn.invalid',
    };
    const vars = spawnSync('node', [script, 'seed_aws_params', 'dev', '--vars-only'], { encoding: 'utf8', env });
    assert.equal(vars.status, 0, vars.stderr);
    const writes = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.ok(writes.length > 0);
    assert.ok(writes.every(write => write.type === 'String'));
    assert.ok(writes.some(write => write.name === '/oxide/dev/deploy/AZTEC_NODE_URL'));
    assert.ok(!writes.some(write => String(write.name).includes('BRIDGE_CLAIM_FPC_CLASS_ID')));
    assert.ok(!writes.some(write => String(write.name).includes('L1_RPC_URL')));
    assert.ok(!writes.some(write => String(write.name).includes('L1_VERIFICATION_RPC_URL')));

    const secrets = spawnSync(
      'node',
      [script, 'seed_aws_params', 'dev', '--unit', 'rop-v1', '--kind', 'operator', '--secrets-only'],
      { encoding: 'utf8', env },
    );
    assert.equal(secrets.status, 0, secrets.stderr);
    assert.match(readFileSync(log, 'utf8'), /oxide-resolver-dev-rop-v1\/db-app/);
    const credential = JSON.parse(readFileSync(written, 'utf8'));
    assert.equal(credential.username, 'resolver_app');
    assert.ok(credential.password.length >= 32);
    assert.ok(!secrets.stdout.includes(credential.password));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('relayer policy inputs are seeded per relayer ID', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-relayer-policy-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const log = path.join(directory, 'writes');
    const env = {
      PATH: `${directory}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_ACCOUNT: '537528034684',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'fakefakefakefakefakefakefakefakefakefake',
      RELAYER_PAYOUT_TOKENS: '0x1111111111111111111111111111111111111111',
      RELAYER_EXCLUDE_PORTALS: '0x2222222222222222222222222222222222222222',
    };
    const result = spawnSync('node',
      [script, 'seed_aws_params', 'dev', '--unit', 'rly-v1', '--kind', 'relayer', '--vars-only'],
      { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    const writes = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(writes.map(write => write.name).sort(), [
      '/oxide/dev/deploy/rly-v1/RELAYER_EXCLUDE_PORTALS',
      '/oxide/dev/deploy/rly-v1/RELAYER_PAYOUT_TOKENS',
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('L2 inputs are seeded per rollup version', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-l2-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const log = path.join(directory, 'writes');
    const env = {
      PATH: `${directory}:${process.env.PATH}`,
      FAKE_LOG: log,
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'fakefakefakefakefakefakefakefakefakefake',
      BRIDGE_CLAIM_FPC_CLASS_ID: '0x123',
    };
    const result = spawnSync('node', [script, 'seed_aws_params', 'dev', '--l2', '1821665230', '--vars-only'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    const writes = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.deepEqual(
      writes.map(write => write.name),
      ['/oxide/dev/deploy/l2/1821665230/BRIDGE_CLAIM_FPC_CLASS_ID'],
    );
    assert.match(result.stdout, /skip L2_AZTEC_NODE_URL \(uses AZTEC_NODE_URL\)/);

    const withUnit = spawnSync('node', [script, 'seed_aws_params', 'dev', '--l2', '1', '--unit', 'rly-v1'], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(withUnit.status, 0);
    assert.match(withUnit.stderr, /usage: seed_aws_params/);
    const badL2 = spawnSync('node', [script, 'seed_aws_params', 'dev', '--l2', 'v5'], { encoding: 'utf8', env });
    assert.notEqual(badL2.status, 0);
    assert.match(badL2.stderr, /Invalid ROLLUP_VERSION: v5/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('environment seeder generates a ClaimFPC password, not a hash', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-env-claim-fpc-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const log = path.join(directory, 'writes');
    const written = path.join(directory, 'secret');
    const env = {
      PATH: `${directory}:${process.env.PATH}`,
      HOME: directory,
      FAKE_LOG: log,
      FAKE_WRITTEN: written,
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'fakefakefakefakefakefakefakefakefakefake',
    };
    const run = spawnSync('node', [script, 'seed_aws_params', 'dev', '--secrets-only'], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(log, 'utf8'), 'oxide/dev/shared/bridge-claim-fpc-password\n');
    const password = readFileSync(written, 'utf8');
    assert.match(password, /^[A-Za-z0-9_-]{31}$/);
    assert.ok(!run.stdout.includes(password));

    const supplied = spawnSync('node', [script, 'seed_aws_params', 'dev', '--secrets-only'], {
      encoding: 'utf8',
      env: { ...env, BRIDGE_CLAIM_FPC_PASSWORD: 'x'.repeat(32) },
    });
    assert.notEqual(supplied.status, 0);
    assert.match(supplied.stderr, /1 to 31 printable ASCII/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
