import { DescribeTaskDefinitionCommand, DescribeTasksCommand, ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { digest } from './plan.js';
import type { TerraformTarget } from './terraform.js';

export interface AccountMigrationInput {
  cluster: string;
  taskDefinition: string;
  image: string;
  schema: string;
  profileSha256: string;
  profileVersion: string;
  subnets: string[];
  securityGroup: string;
  attempt: number;
}

export function accountMigration(target: TerraformTarget, input: AccountMigrationInput, directory: string) {
  const identity = digest({ accountId: target.accountId, region: target.region, ...input });
  const startedBy = `migrate-${identity.slice(0, 28)}`;
  const file = path.join(directory, `${identity}.json`);
  const client = new ECSClient({ region: target.region, credentials: target.credentials });
  const command = ['node', '--import', 'tsx', 'src/db/migrate.ts'];
  const overrides = { containerOverrides: [{ name: 'account-service', command }] };
  const read = (): string | undefined => {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (saved.identity !== identity || typeof saved.taskArn !== 'string') {
        throw new Error('The migration receipt does not match this task.');
      }
      return saved.taskArn;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  };
  const inspect = async () => {
    const taskArn = read();
    if (!taskArn) {
      return { complete: false, taskArn: null, status: 'NOT_STARTED' };
    }
    const result = await client.send(new DescribeTasksCommand({ cluster: input.cluster, tasks: [taskArn] }));
    if (result.failures?.length || result.tasks?.length !== 1) {
      throw new Error('The migration task is no longer observable. Increment migrationAttempt to run it again.');
    }
    const task = result.tasks[0];
    const container = task.containers?.find(c => c.name === 'account-service');
    if (
      task.taskArn !== taskArn ||
      task.taskDefinitionArn !== input.taskDefinition ||
      task.startedBy !== startedBy ||
      digest(task.overrides?.containerOverrides?.map(c => ({ name: c.name, command: c.command }))) !==
        digest(overrides.containerOverrides) ||
      (container?.image && container.image !== input.image) ||
      (container?.imageDigest && container.imageDigest !== input.image.split('@')[1])
    ) {
      throw new Error('The migration task identity differs from the saved request.');
    }
    if (task.lastStatus === 'STOPPED' && (container?.exitCode !== 0 || task.stopCode !== 'EssentialContainerExited')) {
      throw new Error(
        'Account migration did not complete. Inspect its logs, repair the cause and increment migrationAttempt.',
      );
    }
    const complete = task.lastStatus === 'STOPPED' && container?.exitCode === 0;
    if (complete && (container.image !== input.image || container.imageDigest !== input.image.split('@')[1])) {
      throw new Error('The completed migration has no matching image digest.');
    }
    return { complete, taskArn, status: task.lastStatus ?? 'UNKNOWN' };
  };
  const run = async () => {
    const definition = (await client.send(new DescribeTaskDefinitionCommand({ taskDefinition: input.taskDefinition })))
      .taskDefinition;
    const container = definition?.containerDefinitions?.find(c => c.name === 'account-service');
    const env = Object.fromEntries((container?.environment ?? []).map(e => [e.name, e.value]));
    if (
      definition?.taskDefinitionArn !== input.taskDefinition ||
      container?.image !== input.image ||
      env.ACCOUNT_API_IMAGE !== input.image ||
      env.ACCOUNT_DATABASE_SCHEMA !== input.schema ||
      env.CONFIG_PROFILE_SHA256 !== input.profileSha256 ||
      env.CONFIG_VERSION !== input.profileVersion ||
      env.OBSIDION_TIER !== 'staging' ||
      env.IS_TEST_MODE !== 'true'
    ) {
      throw new Error('The migration task definition does not match the reviewed image, profile and schema.');
    }
    if (!read()) {
      const result = await client.send(
        new RunTaskCommand({
          cluster: input.cluster,
          taskDefinition: input.taskDefinition,
          count: 1,
          launchType: 'FARGATE',
          clientToken: identity,
          startedBy,
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: input.subnets,
              securityGroups: [input.securityGroup],
              assignPublicIp: 'DISABLED',
            },
          },
          overrides,
        }),
      );
      const taskArn = result.tasks?.[0]?.taskArn;
      if (result.failures?.length || result.tasks?.length !== 1 || !taskArn) {
        throw new Error('ECS did not return exactly one migration task. Retry the same saved request.');
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.pending`;
      writeFileSync(temporary, JSON.stringify({ identity, taskArn }), { mode: 0o600 });
      renameSync(temporary, file);
    }
    const deadline = Date.now() + 15 * 60 * 1000;
    while (Date.now() < deadline) {
      if ((await inspect()).complete) {
        return;
      }
      console.log(`Waiting for account database migration ${startedBy}.`);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    throw new Error('The migration is still pending. Keep its receipt and retry the same saved request.');
  };
  return { identity, inspect, run, close: () => client.destroy() };
}
