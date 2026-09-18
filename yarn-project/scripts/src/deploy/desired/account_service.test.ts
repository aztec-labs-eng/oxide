import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyResources } from './apply.js';
import type { DesiredContext } from './context.js';
import { type SavedPlan, digest, json, savePlan } from './plan.js';
import { Resources } from './resources.js';

jest.setTimeout(30000);

const account = '482881544723';
const repository = `${account}.dkr.ecr.eu-west-2.amazonaws.com/backend`;
const candidate = `arn:aws:ecs:eu-west-2:${account}:task-definition/account-gen-fresh:2`;
const old = `arn:aws:ecs:eu-west-2:${account}:task-definition/account-gen-fresh:1`;
let stored: Record<string, any> = {};
let migrationComplete = false;
let expired = false;
let applied: any[] = [];
let loseTerraformResponse = false;
let loseMigrationResponse = false;
let migrationCalls = 0;
let directory: string;
let originalEnv: NodeJS.ProcessEnv;
let unrelatedState = 0;
const identity = {
  environment: 'staging' as const,
  desiredDigest: 'a'.repeat(64),
  implementationDigest: 'b'.repeat(64),
};
const bootstrap = {
  ['vpc_id']: 'vpc-test',
  ['subnet_ids']: ['subnet-test'],
  ['cluster_arn']: 'cluster',
  ['execution_role_arn']: 'role',
  ['security_group_id']: 'sg-test',
  ['listener_arn']: 'listener',
  ['alb_dns_name']: 'alb',
  ['certificate_arn']: 'cert',
  ['web_acl_arn']: 'waf',
  ['zone_id']: 'zone',
  ['domain_owner_key_arn']: 'kms',
  ['runtime_secret_arns']: ['ssm'],
  ['origin_secret_parameter']: '/origin',
};

jest.unstable_mockModule('@oxide/deploy-lib/credentials.js', () => ({
  cliCredentialProvider: () => () => Promise.resolve({ accessKeyId: 'test', secretAccessKey: 'test' }),
}));
jest.unstable_mockModule('./wallet_image.js', () => ({
  walletAccountImage: async (input: any) => {
    const digest = await input.imageDigest('verified-attempt-tag');
    return digest ? `${input.imageRepository}@${digest}` : null;
  },
}));
jest.unstable_mockModule('./terraform_source.js', () => ({
  materializeWalletTerraform: (_checkout: string, revision: string, destination: string) => {
    expect(revision).toBe('e'.repeat(40));
    return destination;
  },
}));
jest.unstable_mockModule('./terraform.js', () => ({
  TerraformPlanSchema: { parse: (v: unknown) => v },
  terraformState: () => ({
    pin: json(stored),
    outputs: Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, { value }])),
    addresses: [],
    ids: {},
  }),
  saveTerraformPlan: (_target: unknown, _source: string, root: string, stateKey: string, v: any) => ({
    root,
    stateKey,
    priorManagedDigest: digest(stored),
    variables: JSON.parse(JSON.stringify(v)),
    changes:
      stored.candidate_image === v.image &&
      stored.active_task_definition === v.active_task_definition &&
      stored.profile_sha256 === v.profile_sha256
        ? []
        : [{ address: 'aws_ecs_task_definition.candidate', actions: ['create'] }],
  }),
  applyTerraformPlan: (_target: unknown, p: any, v: any) => {
    expect(v).toEqual(p.variables);
    applied.push(JSON.parse(JSON.stringify(v)));
    stored = {
      ['candidate_image']: v.image,
      ['candidate_task_definition']: candidate,
      ['active_task_definition']: v.active_task_definition,
      ['profile_sha256']: v.profile_sha256,
    };
    if (loseTerraformResponse) {
      loseTerraformResponse = false;
      throw new Error('Terraform response lost');
    }
  },
}));
jest.unstable_mockModule('./account_migration.js', () => ({
  accountMigration: () => ({
    identity: 'migration',
    inspect: () => {
      if (expired) {
        throw new Error('expired receipt');
      }
      return { complete: migrationComplete };
    },
    run: () => {
      migrationCalls++;
      if (loseMigrationResponse) {
        loseMigrationResponse = false;
        throw new Error('migration waiter interrupted');
      }
      migrationComplete = true;
    },
    close: () => {},
  }),
}));
const { addWalletAccountService } = await import('./account_service.js');

beforeEach(() => {
  originalEnv = { ...process.env };
  stored = {};
  applied = [];
  loseTerraformResponse = false;
  loseMigrationResponse = false;
  migrationCalls = 0;
  migrationComplete = false;
  expired = false;
  unrelatedState = 0;
  directory = mkdtempSync(path.join(tmpdir(), 'account-api-graph-'));
  process.env.PATH = `${directory}:${process.env.PATH}`;
  process.env.TEST_API_IMAGE = 'c'.repeat(64);
  writeFileSync(
    path.join(directory, 'aws'),
    `#!/usr/bin/env node
const a=process.argv.slice(2); const digest='sha256:'+process.env.TEST_API_IMAGE;
if(a[0]==='configure') throw Error('Credentials must be mocked');
else if(a[1]==='describe-repositories') console.log(JSON.stringify({repositories:[{imageTagMutability:'IMMUTABLE'}]}));
else if(a[1]==='describe-images') {
 if(process.env.MISSING_IMAGE) {console.error('(ImageNotFoundException)');process.exit(1);}
 console.log(JSON.stringify({imageDetails:[{imageDigest:digest}]}));
} else if(a[1]==='describe-services') console.log(JSON.stringify(process.env.API_READY ? {services:[{status:'ACTIVE',serviceName:'account-gen-fresh',taskDefinition:${JSON.stringify(candidate)},desiredCount:1,runningCount:1,pendingCount:0,deployments:[{status:'PRIMARY',rolloutState:'COMPLETED'}]}]} : {failures:[{reason:'MISSING'}]}));
else if(a[1]==='list-tasks') console.log(JSON.stringify({taskArns:['task']}));
else if(a[1]==='describe-tasks') console.log(JSON.stringify({tasks:[{taskDefinitionArn:process.env.WRONG_TASK ? ${JSON.stringify(old)} : ${JSON.stringify(candidate)},containers:[{name:'account-service',image:${JSON.stringify(repository)}+'@'+digest,imageDigest:digest}]}]}));
else throw Error('unexpected command '+a.join(' '));
`,
    { mode: 0o700 },
  );
  jest.spyOn(STSClient.prototype, 'send').mockImplementation(() => Promise.resolve({ Account: account }) as any);
  jest.spyOn(SSMClient.prototype, 'send').mockImplementation(
    (command: any) =>
      Promise.resolve({
        Parameter: {
          Value: command.input.Name.endsWith('/bootstrap')
            ? JSON.stringify(bootstrap)
            : command.input.Name === '/origin'
              ? 's'.repeat(48)
              : repository,
          Version: 1,
          Type: command.input.WithDecryption ? 'SecureString' : 'String',
        },
      }) as any,
  );
  jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          testMode: true,
          deployment: {
            image: `${repository}@sha256:${process.env.TEST_API_IMAGE}`,
            profileSha256: 'd'.repeat(64),
            versionId: '0.12.0',
            schema: 'account_fresh',
          },
        }),
      ),
    ),
  );
});
afterEach(() => {
  jest.restoreAllMocks();
  process.env = originalEnv;
  rmSync(directory, { recursive: true, force: true });
});

async function graph(savedPlan?: SavedPlan) {
  const context = {
    spec: {
      contracts: { mode: 'managed', registrationFee: '5', registrationMin: '9' },
      zkMoney: {
        target: 'staging',
        accountService: {
          accountId: account,
          region: 'eu-west-2',
          stateBucket: 'obsidion-tfstate-staging',
          listenerPriority: 1200,
          migrationAttempt: 0,
        },
        revision: 'e'.repeat(40),
        label: 'fresh',
        profileSnapshotSha256: 'd'.repeat(64),
        versionId: '0.12.0',
      },
    },
  } as unknown as DesiredContext;
  const resources = new Resources();
  for (const id of ['compatibility', 'profile']) {
    resources.add({
      declaration: { id, kind: 'external', operation: 'read', dependencies: [], inputs: {} },
      observe: () => ({ state: null, complete: true, delta: {} }),
    });
  }
  resources.add({
    declaration: { id: 'unselected', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({ state: unrelatedState, complete: true, delta: {} }),
  });
  const options = {
    checkout: directory,
    planDirectory: directory,
    compatibility: 'compatibility',
    profileDelivery: 'profile',
    assertCheckout: async () => {},
    savedPlan,
  };
  const api = await addWalletAccountService(resources, context, options);
  const apply = async (target: string) => {
    options.savedPlan = savePlan({
      ...identity,
      phase: 'frontend',
      targets: [target],
      nodes: await resources.observe(),
    });
    await applyResources(options.savedPlan, resources, identity, () => {});
  };
  return {
    resources,
    api,
    apply,
    options,
    retry: () => applyResources(options.savedPlan!, resources, identity, () => {}),
  };
}

test('artifact, preparation, migration and activation require successive checked plans', async () => {
  let g = await graph();
  await g.apply('frontend/account-api/prepare');
  expect(stored.active_task_definition).toBeNull();
  expect(applied[0].registration_fee).toBe('5');
  expect(applied[0].registration_min).toBe('9');
  expect((await g.resources.byId.get('frontend/account-api/migrate')!.observe()).blocked).toContain('Prepare');
  g = await graph();
  await g.apply('frontend/account-api/migrate');
  expect(migrationComplete).toBe(true);
  expect(stored.active_task_definition).toBeNull();
  g = await graph();
  await g.apply('frontend/account-api/activate');
  expect(stored.active_task_definition).toBe(candidate);
  process.env.API_READY = 'yes';
  expect((await g.resources.byId.get(g.api.id)!.observe()).complete).toBe(true);
});

test('preparing a changed image preserves the active service revision', async () => {
  stored = {
    ['candidate_image']: `${repository}@sha256:${'a'.repeat(64)}`,
    ['candidate_task_definition']: old,
    ['active_task_definition']: old,
    ['profile_sha256']: 'd'.repeat(64),
  };
  const g = await graph();
  await g.apply('frontend/account-api/prepare');
  expect(stored.active_task_definition).toBe(old);
  expect(stored.candidate_image).toBe(`${repository}@sha256:${'c'.repeat(64)}`);
  expect(applied[0].active_task_definition).toBe(old);
});

test('activation remains blocked until the complete migration command succeeds', async () => {
  stored = {
    ['candidate_image']: `${repository}@sha256:${'c'.repeat(64)}`,
    ['candidate_task_definition']: candidate,
    ['active_task_definition']: null,
    ['profile_sha256']: 'd'.repeat(64),
  };
  const g = await graph();
  expect((await g.resources.byId.get('frontend/account-api/activate')!.observe()).blocked).toContain('migration');
  await expect(g.apply('frontend/account-api/activate')).rejects.toThrow();
  expect(applied).toEqual([]);
});

test('live image and database readiness can prove an active API after ECS loses its old migration receipt', async () => {
  stored = {
    ['candidate_image']: `${repository}@sha256:${'c'.repeat(64)}`,
    ['candidate_task_definition']: candidate,
    ['active_task_definition']: candidate,
    ['profile_sha256']: 'd'.repeat(64),
  };
  expired = true;
  process.env.API_READY = 'yes';
  const g = await graph();
  expect((await g.resources.byId.get('frontend/account-api/migrate')!.observe()).complete).toBe(true);
  expect((await g.resources.byId.get(g.api.id)!.observe()).complete).toBe(true);
  jest.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(new Response('{}', { status: 503 })));
  expect((await g.resources.byId.get(g.api.id)!.observe()).complete).toBe(false);
});

test('missing image permits an artifact target and blocks all Terraform writes', async () => {
  process.env.MISSING_IMAGE = 'yes';
  const g = await graph();
  expect((await g.resources.byId.get('artifacts/wallet-account-api')!.observe()).complete).toBe(false);
  await expect(g.apply('frontend/account-api/prepare')).rejects.toThrow();
  expect(applied).toEqual([]);
});

test('the original prepare plan recovers after Terraform commits but loses its response', async () => {
  const g = await graph();
  loseTerraformResponse = true;
  await expect(g.apply('frontend/account-api/prepare')).rejects.toThrow('response lost');
  const resumed = await graph(g.options.savedPlan);
  await resumed.retry();
  expect(applied).toHaveLength(1);
});

test('the original activation plan recovers after Terraform commits but loses its response', async () => {
  const prepared = await graph();
  await prepared.apply('frontend/account-api/prepare');
  const migration = await graph();
  await migration.apply('frontend/account-api/migrate');
  const activation = await graph();
  loseTerraformResponse = true;
  await expect(activation.apply('frontend/account-api/activate')).rejects.toThrow('response lost');
  process.env.API_READY = 'yes';
  const resumed = await graph(activation.options.savedPlan);
  await resumed.retry();
  expect(applied).toHaveLength(2);
});

test('the original migration plan resumes an interrupted waiter', async () => {
  const prepared = await graph();
  await prepared.apply('frontend/account-api/prepare');
  const migration = await graph();
  loseMigrationResponse = true;
  await expect(migration.apply('frontend/account-api/migrate')).rejects.toThrow('waiter interrupted');
  const resumed = await graph(migration.options.savedPlan);
  await resumed.retry();
  expect(migrationCalls).toBe(2);
  expect(migrationComplete).toBe(true);
});

test('an original prepare plan refuses unrelated Terraform drift before any write', async () => {
  const g = await graph();
  g.options.savedPlan = savePlan({
    ...identity,
    phase: 'frontend',
    targets: ['frontend/account-api/prepare'],
    nodes: await g.resources.observe(),
  });
  stored['unrelated_resource'] = 'changed outside the plan';
  await expect((await graph(g.options.savedPlan)).retry()).rejects.toThrow('changed outside the saved plan');
  expect(applied).toHaveLength(0);
});

test('activation recovery refuses drift in an unselected graph node', async () => {
  await (await graph()).apply('frontend/account-api/prepare');
  await (await graph()).apply('frontend/account-api/migrate');
  const activation = await graph();
  loseTerraformResponse = true;
  await expect(activation.apply('frontend/account-api/activate')).rejects.toThrow('response lost');
  process.env.API_READY = 'yes';
  unrelatedState++;
  await expect((await graph(activation.options.savedPlan)).retry()).rejects.toThrow(
    'unselected changed outside the saved plan',
  );
  expect(applied).toHaveLength(2);
});

test('a different running task cannot replace an expired migration receipt', async () => {
  stored = {
    ['candidate_image']: `${repository}@sha256:${'c'.repeat(64)}`,
    ['candidate_task_definition']: candidate,
    ['active_task_definition']: candidate,
    ['profile_sha256']: 'd'.repeat(64),
  };
  expired = true;
  process.env.API_READY = 'yes';
  process.env.WRONG_TASK = 'yes';
  await expect(graph()).rejects.toThrow('expired receipt');
  expect(applied).toHaveLength(0);
});

test('a healthy response for another profile cannot replace an expired migration receipt', async () => {
  stored = {
    ['candidate_image']: `${repository}@sha256:${'c'.repeat(64)}`,
    ['candidate_task_definition']: candidate,
    ['active_task_definition']: candidate,
    ['profile_sha256']: 'd'.repeat(64),
  };
  expired = true;
  process.env.API_READY = 'yes';
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ testMode: true, deployment: { profileSha256: 'wrong' } }))),
    );
  await expect(graph()).rejects.toThrow('expired receipt');
  expect(applied).toHaveLength(0);
});
