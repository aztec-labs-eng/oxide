import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/log_forwarder/apply_log_forwarder.sh', import.meta.url));
const repository = fileURLToPath(new URL('../../../', import.meta.url));
const arn = 'arn:aws:lambda:eu-west-2:537528034684:function:oxide-log-forwarder-dev';

function driver(t: TestContext) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'log-forwarder-driver-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  const output = path.join(directory, 'output');
  const calls = path.join(directory, 'calls');
  const platformPlan = path.join(directory, 'plan.json');
  mkdirSync(bin);
  const executable = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  executable('aws', `
case "$1 $2" in
  'sts get-caller-identity') echo 537528034684 ;;
  'ssm get-parameter') [[ $4 == /oxide/dev/shared/otel/log-forwarder-arn ]] && echo "${arn}" ;;
  *) exit 2 ;;
esac`);
  executable('node', `
case $2 in
  load_aws_params) echo "export TEE_STATE_BUCKET=state-bucket ENCLAVE_RELEASE_BUCKET=release-bucket" ;;
  prepare_fleet)
    [[ $3 == platform && $6 == release-bucket ]]
    echo '{}' > "$5/platform.tfvars.json"
    echo "$4" > "$5/platform.identity" ;;
  *) exit 2 ;;
esac`);
  executable('terraform', `
echo "\${*//"$MOCK_REPOSITORY"/}" >> "$MOCK_CALLS"
case $2 in
  plan)
    [[ ! -e $MOCK_CALLS.fail ]] || exit 1
    for arg in "$@"; do [[ $arg != -out=* ]] || touch "\${arg#-out=}"; done ;;
  show) [[ -f \${!#} ]]; cat "$MOCK_PLATFORM_PLAN" ;;
  output) echo '{}' ;;
esac`);
  const platformChanges = ({ resource = ['no-op'], vpc = ['no-op'], after = arn as string | null } = {}) => {
    const resources = [{ change: { actions: ['read'] } }, { change: { actions: resource } }];
    const outputs = { vpc_id: { actions: vpc }, log_forwarder_arn: { actions: ['create'], after } };
    writeFileSync(platformPlan, JSON.stringify({ resource_changes: resources, output_changes: outputs }));
  };
  platformChanges();
  const invoke = (...args: string[]) => {
    rmSync(calls, { force: true });
    const result = spawnSync('bash', [script, output, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TARGET_ENVIRONMENT: 'dev',
        MOCK_REPOSITORY: repository,
        MOCK_CALLS: calls,
        MOCK_PLATFORM_PLAN: platformPlan,
      },
    });
    const log = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
    const applied = log.filter(line => / apply /.test(line)).map(line => line.split(' ').at(-1));
    return { ...result, log, applied };
  };
  return { output, calls, invoke, platformChanges };
}

test('log forwarder driver applies its saved plan, then the platform of each fleet in order', t => {
  const { output, invoke } = driver(t);
  const planned = invoke('plan');
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.log[0]!, / -backend-config=key=oxide\/dev\/log-forwarder\/terraform\.tfstate /);
  assert.match(planned.log[1]!, / -var=environment=dev /);
  const applied = invoke('apply', 'flt-v1', 'flt-v2');
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.applied, [
    `${output}/log-forwarder-dev.tfplan`,
    `${output}/flt-v1/platform.tfplan`,
    `${output}/flt-v2/platform.tfplan`,
  ]);
});

test('log forwarder driver applies no platform plan that changes more than the forwarder ARN', t => {
  const { output, invoke, platformChanges } = driver(t);
  assert.equal(invoke('plan').status, 0);
  for (const changes of [{ resource: ['delete', 'create'] }, { vpc: ['update'] }, { after: null }]) {
    platformChanges(changes);
    const refused = invoke('apply', 'flt-v1', 'flt-v2');
    assert.match(refused.stderr, /The platform plan of flt-v1 changes more than log_forwarder_arn/);
    assert.deepEqual(refused.applied, [`${output}/log-forwarder-dev.tfplan`]);
    assert.equal(refused.log.some(line => line.includes('flt-v2')), false);
  }
});

test('log forwarder driver leaves no plan to apply after a failed plan', t => {
  const { calls, invoke } = driver(t);
  assert.equal(invoke('plan').status, 0);
  writeFileSync(`${calls}.fail`, '');
  assert.equal(invoke('plan').status, 1);
  assert.match(invoke('apply').stderr, /log-forwarder-dev\.tfplan is missing/);
});
