import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../infra/root/scripts/root_drift.sh', import.meta.url));
const secret = 'https://oncall.invalid/secret';
const change = (addr: string, action: string) => ({ type: 'planned_change', change: { resource: { addr }, action } });
const summary = (message: string) => ({ type: 'change_summary', '@message': message });

function drift(t: TestContext, code: number, events: (object | string)[]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'root-drift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(script, path.join(dir, 'root_drift.sh'));
  writeFileSync(path.join(dir, 'plan'), events.map(event => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n'));
  writeFileSync(path.join(dir, 'root_terraform.sh'), `#!/usr/bin/env bash\necho "$*" > ${dir}/args\ncat ${dir}/plan\nexit ${code}\n`);
  chmodSync(path.join(dir, 'root_terraform.sh'), 0o755);
  const result = spawnSync('bash', [path.join(dir, 'root_drift.sh'), 'dev'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') },
  });
  const read = (name: string) => readFileSync(path.join(dir, name), 'utf8');
  return { ...result, args: read('args'), summary: read('summary') };
}

test('root_drift.sh plans read-only, passes the wrapper masks to the runner, and lists each change but no value', t => {
  const result = drift(t, 2, [
    `::add-mask::${secret}`,
    change('data.aws_iam_policy_document.alerts_topic', 'read'),
    change('aws_sns_topic_subscription.alerts_oncall[0]', 'create'),
    { type: 'resource_drift', change: { resource: { addr: 'aws_ssm_parameter.url' }, action: 'update', after: secret } },
    { type: 'outputs', outputs: { ci_role_arn: { action: 'update' }, alerts_topic_arn: { action: 'noop' } } },
    summary('Plan: 1 to add, 0 to change, 0 to destroy.'),
  ]);
  const report = [
    '### dev: out of date',
    '- aws_sns_topic_subscription.alerts_oncall[0]: create',
    '- output.ci_role_arn: update',
    'Plan: 1 to add, 0 to change, 0 to destroy.',
    '',
  ].join('\n');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.args, 'dev plan -json -detailed-exitcode -lock=false -input=false\n');
  assert.equal(result.stdout, `::add-mask::${secret}\n${report}`);
  assert.equal(result.summary, report);
});

test('root_drift.sh exits 0 when current, and 1 when the plan fails or has no change summary', t => {
  const current = drift(t, 0, [summary('Plan: 0 to add, 0 to change, 0 to destroy.')]);
  assert.equal(current.status, 0);
  assert.equal(current.summary, '### dev: current\nPlan: 0 to add, 0 to change, 0 to destroy.\n');

  const diagnostic = { detail: 'Resource aws_s3_bucket.this["tee"] has lifecycle.prevent_destroy set.', snippet: { values: [{ statement: secret }] } };
  const failed = drift(t, 1, [{ type: 'diagnostic', '@message': 'Error: Instance cannot be destroyed', diagnostic }]);
  assert.equal(failed.status, 1);
  assert.equal(failed.summary, '### dev: plan failed\n');
  assert.equal(failed.stderr, `Error: Instance cannot be destroyed: ${diagnostic.detail}\n`);

  const unsummarized = drift(t, 2, []);
  assert.equal(unsummarized.status, 1);
  assert.equal(unsummarized.summary, '### dev: plan failed\n');
});
