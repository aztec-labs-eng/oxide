import { DescribeTaskDefinitionCommand, DescribeTasksCommand, ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';
import { afterEach, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { accountMigration } from './account_migration.js';

const directories: string[] = [];
afterEach(() => {
  jest.restoreAllMocks();
  directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'account-migration-'));
  directories.push(directory);
  const target = {
    accountId: '482881544723',
    region: 'eu-west-2',
    bucket: 'staging',
    credentials: () => Promise.resolve({ accessKeyId: 'test', secretAccessKey: 'test' }),
  };
  const input = {
    cluster: 'arn:aws:ecs:eu-west-2:482881544723:cluster/staging',
    taskDefinition: 'arn:aws:ecs:eu-west-2:482881544723:task-definition/account-gen-fresh:1',
    image: `482881544723.dkr.ecr.eu-west-2.amazonaws.com/backend@sha256:${'a'.repeat(64)}`,
    schema: 'account_fresh',
    profileSha256: 'b'.repeat(64),
    profileVersion: '0.12.0',
    subnets: ['subnet-1'],
    securityGroup: 'sg-1',
    attempt: 0,
  };
  const migration = accountMigration(target, input, directory);
  const taskArn = 'arn:aws:ecs:eu-west-2:482881544723:task/staging/one';
  let request: any;
  let loseResponse = false;
  let exitCode = 0;
  let image = input.image;
  let reportedImage = input.image;
  let status = 'STOPPED';
  let mismatch = false;
  let unavailable = false;
  const calls: any[] = [];
  jest.spyOn(ECSClient.prototype, 'send').mockImplementation((command: any) => {
    calls.push(command);
    if (command instanceof DescribeTaskDefinitionCommand) {
      return Promise.resolve({
        taskDefinition: {
          taskDefinitionArn: input.taskDefinition,
          containerDefinitions: [
            {
              name: 'account-service',
              image,
              environment: Object.entries({
                ACCOUNT_API_IMAGE: reportedImage,
                ACCOUNT_DATABASE_SCHEMA: input.schema,
                CONFIG_PROFILE_SHA256: input.profileSha256,
                CONFIG_VERSION: input.profileVersion,
                OBSIDION_TIER: 'staging',
                IS_TEST_MODE: 'true',
              }).map(([name, value]) => ({ name, value })),
            },
          ],
        },
      }) as any;
    }
    if (command instanceof RunTaskCommand) {
      if (request) {
        expect(command.input).toEqual(request);
      }
      request = command.input;
      if (loseResponse) {
        loseResponse = false;
        throw new Error('response lost after ECS accepted the task');
      }
      return Promise.resolve({ tasks: [{ taskArn }] }) as any;
    }
    if (command instanceof DescribeTasksCommand) {
      if (unavailable) {
        return Promise.resolve({ failures: [{ arn: taskArn, reason: 'MISSING' }] }) as any;
      }
      return Promise.resolve({
        tasks: [
          {
            taskArn,
            taskDefinitionArn: mismatch ? 'another-revision' : input.taskDefinition,
            startedBy: request.startedBy,
            overrides: request.overrides,
            lastStatus: status,
            stopCode: status === 'STOPPED' ? 'EssentialContainerExited' : undefined,
            containers: [
              { name: 'account-service', image: input.image, imageDigest: input.image.split('@')[1], exitCode },
            ],
          },
        ],
      }) as any;
    }
    throw new Error('Unexpected ECS operation');
  });
  return {
    input,
    migration,
    directory,
    target,
    calls,
    lose: () => {
      loseResponse = true;
    },
    fail: () => {
      exitCode = 1;
    },
    wrongImage: () => {
      image = 'other';
    },
    wrongReportedImage: () => {
      reportedImage = 'other';
    },
    wrongTask: () => {
      mismatch = true;
    },
    running: () => {
      status = 'RUNNING';
    },
    forget: () => {
      unavailable = true;
    },
  };
}

test('launch pins the task, image, schema, profile, network and complete migration entrypoint', async () => {
  const f = fixture();
  expect((await f.migration.inspect()).complete).toBe(false);
  await f.migration.run();
  expect((await f.migration.inspect()).complete).toBe(true);
  const request = f.calls.find(c => c instanceof RunTaskCommand)!.input;
  expect(request).toMatchObject({
    taskDefinition: f.input.taskDefinition,
    clientToken: f.migration.identity,
    launchType: 'FARGATE',
    count: 1,
    networkConfiguration: {
      awsvpcConfiguration: { subnets: ['subnet-1'], securityGroups: ['sg-1'], assignPublicIp: 'DISABLED' },
    },
    overrides: {
      containerOverrides: [{ name: 'account-service', command: ['node', '--import', 'tsx', 'src/db/migrate.ts'] }],
    },
  });
  await f.migration.run();
  expect(f.calls.filter(c => c instanceof RunTaskCommand)).toHaveLength(1);
});

test('a lost launch response retries with the same ECS idempotency token and parameters', async () => {
  const f = fixture();
  f.lose();
  await expect(f.migration.run()).rejects.toThrow('response lost');
  const recovered = accountMigration(f.target, f.input, f.directory);
  await recovered.run();
  const requests = f.calls.filter(c => c instanceof RunTaskCommand).map(c => c.input);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect((await recovered.inspect()).complete).toBe(true);
});

test('an interrupted waiter resumes an existing task without launching another', async () => {
  const f = fixture();
  await f.migration.run();
  f.running();
  const resumed = accountMigration(f.target, f.input, f.directory);
  expect((await resumed.inspect()).complete).toBe(false);
  expect(f.calls.filter(c => c instanceof RunTaskCommand)).toHaveLength(1);
});

test('SQL or seed failure blocks activation and needs a new explicit attempt', async () => {
  const f = fixture();
  f.fail();
  await expect(f.migration.run()).rejects.toThrow('did not complete');
  await expect(f.migration.inspect()).rejects.toThrow('did not complete');
  const retry = accountMigration(f.target, { ...f.input, attempt: 1 }, f.directory);
  expect(retry.identity).not.toBe(f.migration.identity);
  expect((await retry.inspect()).complete).toBe(false);
});

test('a wrong image prevents the launch', async () => {
  const f = fixture();
  f.wrongImage();
  await expect(f.migration.run()).rejects.toThrow('task definition');
  expect(f.calls.some(c => c instanceof RunTaskCommand)).toBe(false);
});

for (const change of ['wrongTask', 'forget'] as const) {
  test(`a saved receipt does not replace live ECS evidence: ${change}`, async () => {
    const f = fixture();
    await f.migration.run();
    f[change]();
    await expect(f.migration.inspect()).rejects.toThrow();
  });
}

test('a mismatched readiness image pin prevents the launch', async () => {
  const f = fixture();
  f.wrongReportedImage();
  await expect(f.migration.run()).rejects.toThrow('does not match');
  expect(f.calls.filter(c => c instanceof RunTaskCommand)).toHaveLength(0);
});
