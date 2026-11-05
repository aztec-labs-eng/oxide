import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

function driver(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'root-drift-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of [
    'infra/root/scripts/root_terraform.sh',
    'infra/root/scripts/root_drift.sh',
    'environments/profiles/dev.json',
    'deployer/bash/shared/load_deploy_env.sh',
    'deployer/bash/shared/ci_ref_allowed.sh',
  ]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    copyFileSync(path.join(repo, file), path.join(dir, file));
  }
  const profile = JSON.parse(readFileSync(path.join(dir, 'environments/profiles/dev.json'), 'utf8'));
  const config = { bucket: profile.rootStateBucket, key: profile.rootStateKey, region: profile.region };
  mkdirSync(path.join(dir, 'infra/root/.terraform'));
  writeFileSync(path.join(dir, 'infra/root/.terraform/terraform.tfstate'), JSON.stringify({ backend: { type: 's3', config } }));
  const [bin, plan, code, summary] = ['bin', 'plan', 'code', 'summary'].map(name => path.join(dir, name));
  mkdirSync(bin!);
  const mock = (name: string, body: string) => {
    writeFileSync(path.join(bin!, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(path.join(bin!, name), 0o755);
  };
  mock('terraform', `cat ${plan}; exit "$(< ${code})"`);
  mock('node', `echo "export ALERTS_ONCALL_SNS_URL=https://oncall.invalid/secret"`);
  const planned = (exitCode: number, events: (object | string)[]) => {
    writeFileSync(plan!, events.map(event => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n'));
    writeFileSync(code!, String(exitCode));
    rmSync(summary!, { force: true });
  };
  const drift = () => {
    const result = spawnSync('bash', [path.join(dir, 'infra/root/scripts/root_drift.sh'), 'dev'], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, GITHUB_STEP_SUMMARY: summary },
    });
    return { ...result, summary: readFileSync(summary!, 'utf8') };
  };
  return { dir, planned, drift };
}

const secret = 'https://oncall.invalid/secret';
const change = (addr: string, action: string) => ({ type: 'planned_change', change: { resource: { addr }, action } });
const summary = (message: string) => ({ type: 'change_summary', '@message': message });

test('root_drift.sh passes the masks of root_terraform.sh to the runner, lists each change and exits 2 when out of date', t => {
  const { planned, drift } = driver(t);
  planned(2, [
    `::add-mask::${secret}`,
    { type: 'version', terraform: '1.15.6' },
    change('data.aws_iam_policy_document.alerts_topic', 'read'),
    change('aws_sns_topic_subscription.alerts_oncall[0]', 'create'),
    { ...change('aws_s3_bucket.this["tee"]', 'replace'), reason: 'cannot_update' },
    { type: 'resource_drift', change: { resource: { addr: 'aws_ssm_parameter.url' }, action: 'update', after: secret } },
    { type: 'outputs', outputs: { ci_role_arn: { action: 'update' }, alerts_topic_arn: { action: 'noop' } } },
    summary('Plan: 2 to add, 0 to change, 1 to destroy.'),
  ]);
  const result = drift();
  const report = [
    '### dev: out of date',
    '- aws_sns_topic_subscription.alerts_oncall[0]: create',
    '- aws_s3_bucket.this["tee"]: replace',
    '- output.ci_role_arn: update',
    'Plan: 2 to add, 0 to change, 1 to destroy.',
    '',
  ].join('\n');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, `::add-mask::${secret}\n${report}`);
  assert.equal(result.summary, report);
});

test('root_drift.sh exits 0 for a current environment and 1 for a failed plan, and prints no value', t => {
  const { planned, drift } = driver(t);
  planned(0, [summary('Plan: 0 to add, 0 to change, 0 to destroy.')]);
  assert.deepEqual(drift().summary, '### dev: current\nPlan: 0 to add, 0 to change, 0 to destroy.\n');

  planned(1, [
    change('aws_s3_bucket.this["tee"]', 'replace'),
    {
      type: 'diagnostic',
      '@level': 'error',
      '@message': 'Error: Instance cannot be destroyed',
      diagnostic: { detail: 'Resource aws_s3_bucket.this["tee"] has lifecycle.prevent_destroy set.', snippet: { values: [{ statement: secret }] } },
    },
    summary('Plan: 1 to add, 0 to change, 1 to destroy.'),
  ]);
  let result = drift();
  assert.equal(result.status, 1);
  assert.match(result.summary, /^### dev: plan failed\n/);
  assert.match(result.stderr, /Error: Instance cannot be destroyed: Resource aws_s3_bucket\.this\["tee"\] has lifecycle\.prevent_destroy set\./);
  assert.doesNotMatch(result.stdout + result.stderr + result.summary, /oncall\.invalid/);

  planned(2, []);
  result = drift();
  assert.equal(result.status, 1);
  assert.equal(result.summary, '### dev: plan failed\n');
});

test('ci_ref_allowed.sh --first prints the first ref that the CI role trusts, or main when the profile lists none', t => {
  const { dir } = driver(t);
  const profiles = { 'next-first': { ciAllowedRefs: ['refs/heads/next', 'refs/heads/main'] }, unlisted: {} };
  for (const [name, profile] of Object.entries(profiles)) {
    writeFileSync(path.join(dir, `environments/profiles/${name}.json`), JSON.stringify(profile));
  }
  const first = (environment: string) =>
    spawnSync('bash', [path.join(dir, 'deployer/bash/shared/ci_ref_allowed.sh'), '--first'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TARGET_ENVIRONMENT: environment },
    }).stdout;
  assert.equal(first('next-first'), 'refs/heads/next\n');
  assert.equal(first('unlisted'), 'refs/heads/main\n');
});
