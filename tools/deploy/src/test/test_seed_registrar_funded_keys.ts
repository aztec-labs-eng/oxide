import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/tee/seed_registrar_funded_keys.sh', import.meta.url));

// A stand-in AWS CLI that keeps one Secrets Manager value in a file.
const fakeAws = `#!/usr/bin/env bash
store="$FAKE_AWS_DIR/secret"
case "$2" in
  get-secret-value)
    [[ -f $store ]] || { echo ResourceNotFoundException >&2; exit 254; }
    jq -n --rawfile value "$store" '{SecretString: $value}' ;;
  put-secret-value)
    for argument in "$@"; do [[ $argument == file://* ]] && cp "\${argument#file://}" "$store"; done
    echo '{}' ;;
  *) exit 2 ;;
esac
`;

const keys = {
  REGISTRAR_L1_PRIVATE_KEY: `0x${'1'.repeat(64)}`,
  REGISTRAR_AZTEC_OPERATOR_SECRET: `0x${'2'.repeat(64)}`,
  REGISTRAR_AZTEC_OPERATOR_SALT: `0x${'3'.repeat(64)}`,
};
const endpoints = {
  REGISTRAR_L1_RPC_URL: 'https://l1.invalid',
  REGISTRAR_AZTEC_NODE_URL: 'https://node.invalid',
  REGISTRAR_AZTEC_NODE_API_KEY: 'api-key',
};

test('registrar keys are assembled into the funded-keys secret, or an existing one is kept', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'seed-registrar-'));
  try {
    writeFileSync(path.join(directory, 'aws'), fakeAws);
    chmodSync(path.join(directory, 'aws'), 0o755);
    const outputs = path.join(directory, 'outputs.json');
    writeFileSync(outputs, JSON.stringify({ secret_arns: { value: { 'registrar/funded-keys': 'arn:test' } } }));
    const seed = (inputs: Record<string, string>) => spawnSync('bash', [script, outputs], {
      encoding: 'utf8',
      env: { PATH: `${directory}:${process.env.PATH}`, HOME: directory, FAKE_AWS_DIR: directory, ...inputs },
    });
    const secret = path.join(directory, 'secret');

    assert.notEqual(seed({}).status, 0, 'nothing to seed and no existing value');
    assert.notEqual(seed({ REGISTRAR_L1_PRIVATE_KEY: keys.REGISTRAR_L1_PRIVATE_KEY, ...endpoints }).status, 0);
    assert.notEqual(seed({ ...keys, REGISTRAR_L1_RPC_URL: endpoints.REGISTRAR_L1_RPC_URL }).status, 0);
    assert.equal(existsSync(secret), false);

    const first = seed({ ...keys, ...endpoints });
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(readFileSync(secret, 'utf8')), {
      L1_RPC_URL: endpoints.REGISTRAR_L1_RPC_URL,
      L1_PRIVATE_KEY: keys.REGISTRAR_L1_PRIVATE_KEY,
      AZTEC_NODE_URL: endpoints.REGISTRAR_AZTEC_NODE_URL,
      AZTEC_NODE_API_KEY: endpoints.REGISTRAR_AZTEC_NODE_API_KEY,
      AZTEC_OPERATOR_SECRET: keys.REGISTRAR_AZTEC_OPERATOR_SECRET,
      AZTEC_OPERATOR_SALT: keys.REGISTRAR_AZTEC_OPERATOR_SALT,
    });

    const rerun = seed({});
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(seed({ ...keys, ...endpoints }).stdout, /is current/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
