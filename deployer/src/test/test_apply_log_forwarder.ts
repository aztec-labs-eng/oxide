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
const arn = 'arn:aws:lambda:eu-west-2:537528034684:function:oxide-log-forwarder-dev';

function driver(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'log-forwarder-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, out, calls, plan] = ['bin', 'out', 'calls', 'plan.json'].map(name => path.join(dir, name));
  mkdirSync(bin!);
  const mock = (name: string, body: string) => {
    writeFileSync(path.join(bin!, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(path.join(bin!, name), 0o755);
  };
  mock('aws', `case "$1 $2" in
  'sts get-caller-identity') echo 537528034684 ;;
  'ssm get-parameter') [[ $4 == /oxide/dev/shared/otel/log-forwarder-arn ]] && echo ${arn} ;;
  *) exit 2 ;;
esac`);
  mock('node', `case $2 in
  load_aws_params) echo "export TEE_STATE_BUCKET=state ENCLAVE_RELEASE_BUCKET=release" ;;
  prepare_fleet) [[ $3 == platform ]]; echo '{}' > "$5/platform.tfvars.json"; echo "$4" > "$5/platform.identity" ;;
  *) exit 2 ;;
esac`);
  mock('terraform', `echo "$*" >> ${calls}
case $2 in
  plan) [[ ! -e ${calls}.fail ]] || exit 1; for a; do [[ $a != -out=* ]] || touch "\${a#-out=}"; done ;;
  show) cat ${plan} ;;
  output) echo '{}' ;;
esac`);
  const platformPlan = ({ resource = ['no-op'], vpc = ['no-op'], after = arn as string | null } = {}) =>
    writeFileSync(
      plan!,
      JSON.stringify({
        resource_changes: [{ change: { actions: ['read'] } }, { change: { actions: resource } }],
        output_changes: { vpc_id: { actions: vpc }, log_forwarder_arn: { actions: ['create'], after } },
      }),
    );
  platformPlan();
  const run = (...args: string[]) => {
    rmSync(calls!, { force: true });
    const result = spawnSync('bash', [script, out!, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TARGET_ENVIRONMENT: 'dev' },
    });
    const log = existsSync(calls!) ? readFileSync(calls!, 'utf8').trim().split('\n') : [];
    const applied = log.filter(line => / apply /.test(line)).map(line => line.split(' ').at(-1));
    return { ...result, log, applied };
  };
  return { out: out!, calls: calls!, run, platformPlan };
}

test('applies the forwarder plan, then each fleet platform in order', t => {
  const { out, run } = driver(t);
  const planned = run('plan');
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.log[0]!, / -backend-config=key=oxide\/dev\/log-forwarder\/terraform\.tfstate /);
  assert.match(planned.log[1]!, / -var=environment=dev /);
  const applied = run('apply', 'flt-v1', 'flt-v2');
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.applied, [
    `${out}/log-forwarder-dev.tfplan`,
    `${out}/flt-v1/platform.tfplan`,
    `${out}/flt-v2/platform.tfplan`,
  ]);
});

test('refuses a platform plan that changes more than the forwarder ARN', t => {
  const { out, run, platformPlan } = driver(t);
  assert.equal(run('plan').status, 0);
  for (const changes of [{ resource: ['delete', 'create'] }, { vpc: ['update'] }, { after: null }]) {
    platformPlan(changes);
    const refused = run('apply', 'flt-v1', 'flt-v2');
    assert.match(refused.stderr, /platform plan of flt-v1 changes more than log_forwarder_arn/);
    assert.deepEqual(refused.applied, [`${out}/log-forwarder-dev.tfplan`]);
    assert.equal(refused.log.some(line => line.includes('flt-v2')), false);
  }
});

test('leaves no plan after a failed plan', t => {
  const { calls, run } = driver(t);
  assert.equal(run('plan').status, 0);
  writeFileSync(`${calls}.fail`, '');
  assert.equal(run('plan').status, 1);
  assert.match(run('apply').stderr, /log-forwarder-dev\.tfplan is missing/);
});
