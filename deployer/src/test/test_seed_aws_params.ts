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
      *'/registrar/l1-private-key '*|*'/name-owner-keystore '*|*'/bridge-claim-fpc-password '*)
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

test('greenfield seeder writes public vars only to SSM and a unit secret only to Secrets Manager', () => {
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
      DEPLOYMENT_MAX_SPEND_WEI: '300',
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
    assert.ok(!writes.some(write => String(write.name).includes('L1_RPC_URL')));
    assert.ok(!writes.some(write => String(write.name).includes('L1_VERIFICATION_RPC_URL')));

    const key = `0x${'3'.repeat(64)}`;
    const secrets = spawnSync('node', [script, 'seed_aws_params', 'dev', '--unit', 'flt-v1', '--secrets-only'], {
      encoding: 'utf8',
      env: { ...env, REGISTRAR_L1_PRIVATE_KEY: key },
    });
    assert.equal(secrets.status, 0, secrets.stderr);
    assert.match(readFileSync(log, 'utf8'), /oxide-tee-dev-flt-v1\/registrar\/l1-private-key/);
    assert.equal(readFileSync(written, 'utf8'), key);
    assert.ok(!secrets.stdout.includes(key));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('--only seeds the named inputs and creates no others', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-env-only-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const log = path.join(directory, 'writes');
    const written = path.join(directory, 'secret');
    const supplied = path.join(directory, 'name-owner.json');
    writeFileSync(supplied, JSON.stringify({ keystore: '{"version":3}', password: 'password' }));
    const env = {
      PATH: `${directory}:${process.env.PATH}`,
      HOME: directory,
      FAKE_LOG: log,
      FAKE_WRITTEN: written,
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'fakefakefakefakefakefakefakefakefakefake',
      NAME_OWNER_KEYSTORE_FILE: supplied,
    };
    // Without --only, the seeder would also generate the missing ClaimFPC password.
    const run = spawnSync(
      'node',
      [script, 'seed_aws_params', 'dev', '--secrets-only', '--only', 'NAME_OWNER_KEYSTORE'],
      { encoding: 'utf8', env },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(log, 'utf8'), 'oxide/dev/shared/name-owner-keystore\n');
    const wrong = spawnSync(
      'node',
      [script, 'seed_aws_params', 'dev', '--vars-only', '--only', 'NAME_OWNER_KEYSTORE'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /NAME_OWNER_KEYSTORE cannot be seeded here/);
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
