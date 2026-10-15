import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/tee/check_tee_services_bootstrap.sh', import.meta.url));
const stateKey = 'tee/dev/flt-v1/services/terraform.tfstate';
const validOutputs = {
  fleet_id: { value: 'flt-v1' },
  secret_arns: {
    value: {
      'registrar/l1-private-key': 'arn:aws:secretsmanager:eu-west-2:123456789012:secret:key',
      'registrar/operator': 'arn:aws:secretsmanager:eu-west-2:123456789012:secret:operator',
    },
  },
  cluster_name: { value: 'fleet-cluster' },
  registrar_service_name: { value: 'registrar' },
};

test('TEE services bootstrap skips count zero after a successful prior apply', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'tee-services-bootstrap-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  const output = path.join(directory, 'output');
  mkdirSync(bin);
  mkdirSync(output);
  const executable = (name: string, body: string) => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(file, 0o755);
  };
  executable('aws', `
[[ $1 == s3api && $2 == list-objects-v2 ]] || exit 2
[[ \${MOCK_AWS_FAIL:-0} == 0 ]] || exit 3
cat "$MOCK_STATE_OBJECTS"
`);
  executable('node', `
[[ $2 == prepare_fleet && $3 == services ]] || exit 2
printf '{"fleet_id":"flt-v1"}\n' > "$5/services-0.tfvars.json"
printf 'flt-v1\\nhash\\n' > "$5/services-0.identity"
`);
  executable('terraform', `
case $2 in
  init) exit 0 ;;
  output) cat "$MOCK_OUTPUTS" ;;
  *) exit 2 ;;
esac
`);
  const listing = path.join(directory, 'state-listing.json');
  const outputs = path.join(directory, 'services-outputs.json');
  const changes = path.join(output, 'changes.json');
  const invoke = (first: boolean, stateExists: boolean, terraformOutputs: object = validOutputs, awsFail = false) => {
    writeFileSync(changes, JSON.stringify({ first }));
    writeFileSync(listing, JSON.stringify(stateExists ? { Contents: [{ Key: stateKey }] } : {}));
    writeFileSync(outputs, JSON.stringify(terraformOutputs));
    return spawnSync('bash', [script, 'flt-v1', output], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TARGET_ENVIRONMENT: 'dev',
        TEE_STATE_BUCKET: 'state-bucket',
        ENCLAVE_RELEASE_BUCKET: 'release-bucket',
        MOCK_STATE_OBJECTS: listing,
        MOCK_OUTPUTS: outputs,
        MOCK_AWS_FAIL: awsFail ? '1' : '0',
      },
    });
  };

  const first = invoke(true, false);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), 'true');

  const resumed = invoke(true, true);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout.trim(), 'false');

  const published = invoke(false, true);
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout.trim(), 'false');

  const partial = invoke(true, true, {});
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /incomplete outputs/);

  const missingPublishedState = invoke(false, false);
  assert.notEqual(missingPublishedState.status, 0);
  assert.match(missingPublishedState.stderr, /Published fleet is missing its TEE services state/);

  const incompletePublishedState = invoke(false, true, {});
  assert.notEqual(incompletePublishedState.status, 0);
  assert.match(incompletePublishedState.stderr, /incomplete outputs/);

  const wrongFleet = invoke(true, true, { ...validOutputs, fleet_id: { value: 'flt-other' } });
  assert.notEqual(wrongFleet.status, 0);
  assert.match(wrongFleet.stderr, /another fleet/);
  assert.notEqual(invoke(true, false, validOutputs, true).status, 0);
});
