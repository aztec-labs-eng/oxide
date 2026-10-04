import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/tee/seed_registrar_funded_keys.sh', import.meta.url));
const fakeAws = `#!/usr/bin/env bash
case "$1 $2" in
  'sts get-caller-identity') echo '{"Account":"537528034684"}' ;;
  'secretsmanager describe-secret') echo '{"Name":"existing"}' ;;
  'secretsmanager get-secret-value') echo '{"SecretString":"existing"}' ;;
  *) exit 2 ;;
esac
`;

test('registrar seeding selects only this fleet’s unit secrets', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-registrar-v2-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const outputs = path.join(directory, 'outputs.json');
    writeFileSync(
      outputs,
      JSON.stringify({
        secret_arns: {
          value: {
            'registrar/l1-private-key': 'arn:test:key',
            'registrar/operator': 'arn:test:operator',
          },
        },
      }),
    );
    const run = (file: string) =>
      spawnSync('bash', [script, file], {
        encoding: 'utf8',
        env: {
          PATH: `${directory}:${process.env.PATH}`,
          HOME: directory,
          TARGET_ENVIRONMENT: 'dev',
          TEE_FLEET_ID: 'flt-v1',
        },
      });
    const seeded = run(outputs);
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.match(seeded.stdout, /skip REGISTRAR_L1_PRIVATE_KEY/);
    assert.match(seeded.stdout, /skip REGISTRAR_AZTEC_OPERATOR/);
    const absent = path.join(directory, 'absent.json');
    writeFileSync(absent, JSON.stringify({ secret_arns: { value: {} } }));
    assert.notEqual(run(absent).status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
