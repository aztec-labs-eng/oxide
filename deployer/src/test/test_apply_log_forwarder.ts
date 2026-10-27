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
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/log_forwarder/apply_log_forwarder.sh', import.meta.url));
const repository = fileURLToPath(new URL('../../../', import.meta.url));
const account = '537528034684';
const arn = `arn:aws:lambda:eu-west-2:${account}:function:oxide-log-forwarder-dev`;

test('log forwarder driver applies the reviewed forwarder plan, then the platform of each fleet', t => {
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
  'sts get-caller-identity') echo "$MOCK_ACCOUNT" ;;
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
printf '%s %s\\n' "\${TF_DATA_DIR#"$MOCK_OUTPUT"/}" "\${*//"$MOCK_REPOSITORY"/}" >> "$MOCK_CALLS"
case $2 in
  plan)
    [[ ! -e $MOCK_CALLS.fail ]] || exit 1
    for arg in "$@"; do [[ $arg != -out=* ]] || touch "\${arg#-out=}"; done ;;
  show) cat "$MOCK_PLATFORM_PLAN" ;;
  output) echo '{}' ;;
esac`);
  const invoke = (caller: string, ...args: string[]) => {
    rmSync(calls, { force: true });
    const result = spawnSync('bash', [script, output, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TARGET_ENVIRONMENT: 'dev',
        MOCK_ACCOUNT: caller,
        MOCK_OUTPUT: output,
        MOCK_REPOSITORY: repository,
        MOCK_CALLS: calls,
        MOCK_PLATFORM_PLAN: platformPlan,
      },
    });
    return { ...result, log: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
  };
  const platformChanges = ({ resource = ['no-op'], vpc = ['no-op'], after = arn as string | null } = {}) => {
    const resources = [{ change: { actions: ['read'] } }, { change: { actions: resource } }];
    const outputs = { vpc_id: { actions: vpc }, log_forwarder_arn: { actions: ['create'], after } };
    writeFileSync(platformPlan, JSON.stringify({ resource_changes: resources, output_changes: outputs }));
  };

  const fleetInPlan = invoke(account, 'plan', 'flt-v1');
  assert.deepEqual([fleetInPlan.status, fleetInPlan.log], [2, []]);
  const otherAccount = invoke('000000000000', 'plan');
  assert.deepEqual([otherAccount.status, otherAccount.log], [1, []]);
  assert.match(otherAccount.stderr, /account 000000000000, not 537528034684/);
  const unplanned = invoke(account, 'apply', 'flt-v1');
  assert.deepEqual([unplanned.status, unplanned.log], [1, []]);
  assert.match(unplanned.stderr, /log-forwarder-dev\.tfplan is missing; run the plan phase first/);

  const forwarder = '.terraform-log-forwarder -chdir=infra/log-forwarder';
  const forwarderInit =
    `${forwarder} init -reconfigure -input=false -backend-config=bucket=oxidepoc-tfstate-dev ` +
    '-backend-config=key=oxide/dev/log-forwarder/terraform.tfstate -backend-config=region=eu-west-2';
  const planned = invoke(account, 'plan');
  assert.equal(planned.status, 0, planned.stderr);
  assert.deepEqual(planned.log, [
    forwarderInit,
    `${forwarder} plan -input=false -lock-timeout=5m -var=environment=dev -out=${output}/log-forwarder-dev.tfplan`,
  ]);

  const platform = (fleet: string) => {
    const tf = `${fleet}/.terraform-platform -chdir=infra/tee/platform`;
    const init =
      `${tf} init -reconfigure -input=false -backend-config=bucket=state-bucket -backend-config=region=eu-west-2 ` +
      `-backend-config=key=tee/dev/${fleet}/platform/terraform.tfstate`;
    const plan = `${output}/${fleet}/platform.tfplan`;
    return [
      init,
      `${tf} validate`,
      `${tf} plan -input=false -lock-timeout=5m -var-file=${output}/${fleet}/platform.tfvars.json -out=${plan}`,
      `${tf} show -json ${plan}`,
      init,
      `${tf} apply -input=false -lock-timeout=5m ${plan}`,
      `${tf} output -json`,
    ];
  };
  platformChanges();
  const applied = invoke(account, 'apply', 'flt-v1', 'flt-v2');
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.log, [
    forwarderInit,
    `${forwarder} apply -input=false -lock-timeout=5m ${output}/log-forwarder-dev.tfplan`,
    ...platform('flt-v1'),
    ...platform('flt-v2'),
  ]);

  for (const changes of [{ resource: ['delete', 'create'] }, { vpc: ['update'] }, { after: null }]) {
    platformChanges(changes);
    const refused = invoke(account, 'apply', 'flt-v1', 'flt-v2');
    assert.equal(refused.status, 1, JSON.stringify(changes));
    assert.match(refused.stderr, /The platform plan of flt-v1 changes more than log_forwarder_arn/);
    assert.equal(refused.log.at(-1), platform('flt-v1')[3]);
  }

  writeFileSync(`${calls}.fail`, '');
  assert.equal(invoke(account, 'plan').status, 1);
  assert.match(invoke(account, 'apply').stderr, /log-forwarder-dev\.tfplan is missing/);
});
