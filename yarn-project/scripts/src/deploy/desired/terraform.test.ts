import { GetObjectCommand, type GetObjectCommandInput, S3Client } from '@aws-sdk/client-s3';
import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, expect, jest, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { TerraformTarget } from './terraform.js';
import { applyTerraformPlan, saveTerraformPlan } from './terraform.js';

const temporary: string[] = [];
const originalEnv = { ...process.env };
afterEach(() => {
  jest.restoreAllMocks();
  process.env = { ...originalEnv };
  temporary.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

async function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'desired-terraform-test-'));
  temporary.push(directory);
  const source = path.join(directory, 'source');
  mkdirSync(source);
  writeFileSync(path.join(source, 'main.tf'), 'terraform {}');
  writeFileSync(path.join(source, '.terraform.lock.hcl'), 'provider lock');
  const calls = path.join(directory, 'calls.jsonl');
  writeFileSync(
    path.join(directory, 'terraform'),
    `#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
const command=args[1];
fs.appendFileSync(process.env.TERRAFORM_TEST_CALLS,JSON.stringify({args,env:{workspace:process.env.TF_WORKSPACE,flags:process.env.TF_CLI_ARGS_apply,variable:process.env.TF_VAR_owner,profile:process.env.AWS_PROFILE,config:process.env.TF_CLI_CONFIG_FILE}})+'\\n');
const resources=[{address:'terraform_data.owner',mode:'managed',values:{id:'owned',input:process.env.TERRAFORM_TEST_DRIFT==='yes'?'changed':'before'}}];
if(command==='workspace') console.log('default');
else if(command==='version') console.log(JSON.stringify({terraform_version:'1.14.9'}));
else if(command==='plan') fs.writeFileSync(args.find(a=>a.startsWith('-out=')).slice(5),'saved binary');
else if(command==='show') console.log(args.includes('-json')?JSON.stringify({terraform_version:'1.14.9',prior_state:{values:{root_module:{resources}}},planned_values:{root_module:{resources}},resource_changes:[{address:'terraform_data.owner',mode:'managed',change:{actions:['update']}}]}):'review');
`,
    { mode: 0o700 },
  );
  process.env.PATH = `${directory}:${process.env.PATH}`;
  process.env.TERRAFORM_TEST_CALLS = calls;
  process.env.TF_WORKSPACE = 'wrong-environment';
  process.env['TF_CLI_ARGS_apply'] = '-auto-approve -target=wrong';
  process.env['TF_VAR_owner'] = 'wrong';
  process.env.TF_CLI_CONFIG_FILE = '/some/provider-override';
  process.env.AWS_PROFILE = 'wrong';
  let serial = 1;
  const stateReads: GetObjectCommandInput[] = [];
  jest.spyOn(STSClient.prototype, 'send').mockImplementation(() => Promise.resolve({ Account: '123456789012' }) as any);
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((command: any) => {
    if (!(command instanceof GetObjectCommand)) {
      throw new Error('Unexpected AWS mutation');
    }
    stateReads.push(command.input);
    return Promise.resolve({
      Body: { transformToString: () => Promise.resolve(JSON.stringify({ lineage: 'one', serial, resources: [] })) },
    }) as any;
  });
  const context = {
    accountId: '123456789012',
    region: 'eu-west-2',
    bucket: 'wallet-state',
    credentials: () => Promise.resolve({ accessKeyId: 'test', secretAccessKey: 'test' }),
  } as TerraformTarget;
  const variables = { owner: 'intended' };
  const plan = await saveTerraformPlan(context, source, path.join(directory, 'root'), 'reviewed.tfstate', variables);
  return {
    context,
    stateReads,
    variables,
    plan,
    driftState: () => serial++,
    calls: () =>
      readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line)),
  };
}

test('apply uses the reviewed binary and backend, with ambient workspace and overrides removed', async () => {
  const f = await fixture();
  await applyTerraformPlan(f.context, f.plan, f.variables);
  const calls = f.calls();
  expect(calls.at(-1).args).toEqual([`-chdir=${f.plan.root}`, 'apply', '-input=false', f.plan.binary]);
  expect(
    calls.some(
      call => call.args.includes('-reconfigure') && call.args.includes('-backend-config=key=reviewed.tfstate'),
    ),
  ).toBe(true);
  expect(
    calls.every(call => JSON.stringify(call.env) === JSON.stringify({ workspace: 'default', config: '/dev/null' })),
  ).toBe(true);
});

for (const drift of ['state', 'resource', 'binary', 'configuration', 'variables'] as const) {
  test(`refuses ${drift} drift before Terraform apply`, async () => {
    const f = await fixture();
    if (drift === 'state') {
      f.driftState();
    }
    if (drift === 'resource') {
      process.env.TERRAFORM_TEST_DRIFT = 'yes';
    }
    if (drift === 'binary') {
      writeFileSync(f.plan.binary, 'replacement plan');
    }
    if (drift === 'configuration') {
      writeFileSync(path.join(f.plan.root, 'main.tf'), 'changed');
    }
    if (drift === 'variables') {
      f.variables.owner = 'another';
    }
    await expect(applyTerraformPlan(f.context, f.plan, f.variables)).rejects.toThrow('changed');
    expect(f.calls().some(call => call.args[1] === 'apply')).toBe(false);
  });
}

test('state reads, plans and applies use the same explicit account and backend', async () => {
  const f = await fixture();
  await applyTerraformPlan(f.context, f.plan, f.variables);
  expect(f.plan.target).toEqual({ accountId: '123456789012', region: 'eu-west-2', bucket: 'wallet-state' });
  expect(f.stateReads.length).toBeGreaterThan(2);
  expect(
    f.stateReads.every(
      r => r.Bucket === 'wallet-state' && r.ExpectedBucketOwner === '123456789012' && r.Key === 'reviewed.tfstate',
    ),
  ).toBe(true);
  expect(
    f
      .calls()
      .filter(c => c.args[1] === 'init')
      .every(
        c =>
          c.args.includes('-backend-config=bucket=wallet-state') && c.args.includes('-backend-config=region=eu-west-2'),
      ),
  ).toBe(true);
});

for (const field of ['accountId', 'region', 'bucket'] as const) {
  test(`refuses changed Terraform ${field} before any command or state read`, async () => {
    const f = await fixture();
    const calls = f.calls().length;
    const reads = f.stateReads.length;
    f.context[field] = field === 'accountId' ? '999999999999' : 'other';
    await expect(applyTerraformPlan(f.context, f.plan, f.variables)).rejects.toThrow('changed');
    expect(f.calls()).toHaveLength(calls);
    expect(f.stateReads).toHaveLength(reads);
  });
}

test('refuses credentials for a different account before applying a saved plan', async () => {
  const f = await fixture();
  jest.spyOn(STSClient.prototype, 'send').mockImplementation(() => Promise.resolve({ Account: '999999999999' }) as any);
  const calls = f.calls().length;
  await expect(applyTerraformPlan(f.context, f.plan, f.variables)).rejects.toThrow('different AWS account');
  expect(f.calls()).toHaveLength(calls);
});
