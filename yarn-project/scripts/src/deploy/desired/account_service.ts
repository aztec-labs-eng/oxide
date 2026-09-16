import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

import { accountMigration } from './account_migration.js';
import { REPO_ROOT } from './artifacts.js';
import type { DesiredContext } from './context.js';
import { type Json, type SavedPlan, json } from './plan.js';
import type { Resources } from './resources.js';
import {
  type TerraformPlan,
  TerraformPlanSchema,
  type TerraformTarget,
  applyTerraformPlan,
  saveTerraformPlan,
  terraformState,
} from './terraform.js';
import { materializeWalletTerraform } from './terraform_source.js';
import { walletAccountImage } from './wallet_image.js';
import { runPinnedWorkflow } from './workflow.js';

const exec = promisify(execFile);
const Bootstrap = z.strictObject({
  ['vpc_id']: z.string(),
  ['subnet_ids']: z.array(z.string()).min(1),
  ['cluster_arn']: z.string(),
  ['execution_role_arn']: z.string(),
  ['security_group_id']: z.string(),
  ['listener_arn']: z.string(),
  ['alb_dns_name']: z.string(),
  ['certificate_arn']: z.string(),
  ['web_acl_arn']: z.string(),
  ['zone_id']: z.string(),
  ['domain_owner_key_arn']: z.string(),
  ['runtime_secret_arns']: z.array(z.string()).min(1),
  ['origin_secret_parameter']: z.string(),
});

export async function addWalletAccountService(
  resources: Resources,
  context: DesiredContext,
  options: {
    checkout: string;
    planDirectory: string;
    frontendProfile?: string;
    savedPlan?: SavedPlan;
    compatibility: string;
    profileDelivery: string;
    assertCheckout: () => Promise<unknown>;
  },
) {
  const config = context.spec.zkMoney!;
  if (config.target !== 'staging') {
    throw new Error('This operation requires a generation frontend.');
  }
  const api = config.accountService;
  if (!('mode' in context.spec.contracts)) {
    throw new Error('A fresh wallet API requires managed environment contracts and their registration schedule.');
  }
  const schedule = context.spec.contracts;
  const target: TerraformTarget = {
    accountId: api.accountId,
    region: api.region,
    bucket: api.stateBucket,
    credentials: cliCredentialProvider(options.frontendProfile),
  };
  const aws = async (args: string[]) => {
    const credentials = await target.credentials();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AWS_REGION: target.region,
      AWS_DEFAULT_REGION: target.region,
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: credentials.sessionToken ?? '',
      AWS_PAGER: '',
    };
    delete env.AWS_PROFILE;
    return JSON.parse((await exec('aws', [...args, '--output', 'json'], { env, maxBuffer: 4 * 1024 * 1024 })).stdout);
  };
  const settings = { region: target.region, credentials: target.credentials };
  const sts = new STSClient(settings);
  if ((await sts.send(new GetCallerIdentityCommand({})).finally(() => sts.destroy())).Account !== target.accountId) {
    throw new Error('Wallet API credentials select a different AWS account.');
  }
  const ssm = new SSMClient(settings);
  const parameter = async (name: string, decrypt = false) => {
    const value = (await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }))).Parameter;
    if (!value?.Value || !value.Version || value.Type !== (decrypt ? 'SecureString' : 'String')) {
      throw new Error(`Wallet bootstrap parameter ${name} is missing or has the wrong type.`);
    }
    return value;
  };
  let bootstrap: z.infer<typeof Bootstrap>;
  let origin: string;
  let originVersion: number;
  let repository: string;
  try {
    bootstrap = Bootstrap.parse(
      JSON.parse((await parameter('/obsidion/staging/facts/account-generations/bootstrap')).Value!),
    );
    const secret = await parameter(bootstrap.origin_secret_parameter, true);
    origin = secret.Value!;
    originVersion = secret.Version!;
    repository = (await parameter('/obsidion/staging/facts/backend/ecr-url')).Value!;
  } finally {
    ssm.destroy();
  }
  if (!repository.startsWith(`${target.accountId}.dkr.ecr.${target.region}.amazonaws.com/`)) {
    throw new Error('The account API image repository belongs to another account or region.');
  }
  const repositoryName = repository.slice(repository.indexOf('/') + 1);
  const image = async (): Promise<string | null> => {
    const repo = (
      await aws([
        'ecr',
        'describe-repositories',
        '--registry-id',
        target.accountId,
        '--repository-names',
        repositoryName,
      ])
    ).repositories?.[0];
    if (repo?.imageTagMutability !== 'IMMUTABLE') {
      throw new Error('The account API repository must use immutable tags without exclusions.');
    }
    return walletAccountImage({
      repository: config.repository,
      revision: config.revision,
      imageRepository: repository,
      imageDigest: async imageTag => {
        try {
          const result = await aws([
            'ecr',
            'describe-images',
            '--registry-id',
            target.accountId,
            '--repository-name',
            repositoryName,
            '--image-ids',
            `imageTag=${imageTag}`,
          ]);
          const hash = result.imageDetails?.[0]?.imageDigest;
          if (typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(hash)) {
            throw new Error('The account API image has no valid digest.');
          }
          return hash;
        } catch (error) {
          if (
            error &&
            typeof error === 'object' &&
            'stderr' in error &&
            String(error.stderr).includes('(ImageNotFoundException)')
          ) {
            return null;
          }
          throw error;
        }
      },
    });
  };
  const artifact = resources.add({
    declaration: {
      id: 'artifacts/wallet-account-api',
      kind: 'artifact',
      operation: 'converge',
      dependencies: [options.compatibility],
      inputs: json({ repository, revision: config.revision }),
    },
    observe: async () => {
      const uri = await image();
      return { state: uri, complete: uri !== null, delta: { repository, revision: config.revision, image: uri } };
    },
    apply: async () => {
      await options.assertCheckout();
      const requestId = createHash('sha256')
        .update(JSON.stringify({ revision: config.revision, service: 'account-service', target: 'staging' }))
        .digest('hex');
      await runPinnedWorkflow({
        repository: config.repository,
        ref: config.ref,
        revision: config.revision,
        workflow: 'deploy-backend.yml',
        requestId,
        inputs: {
          services: 'account-service',
          ['build_only']: 'true',
          ['desired_revision']: config.revision,
          ['desired_request_id']: requestId,
        },
        pendingOperations: context.pendingOperations,
      });
    },
  });
  const stateKey = `iac/account-generations/${config.label}/terraform.tfstate`;
  const state = await terraformState(target, stateKey);
  const currentActive = state.outputs.active_task_definition?.value ?? null;
  const currentImage = state.outputs.candidate_image?.value;
  const candidate = state.outputs.candidate_task_definition?.value;
  const uri = await image();
  const variables: Record<string, Json> | undefined = uri
    ? {
        ['registration_fee']: schedule.registrationFee,
        ['registration_min']: schedule.registrationMin,
        generation: config.label,
        image: uri,
        ['profile_sha256']: config.profileSnapshotSha256,
        ['profile_version']: config.versionId,
        ['listener_priority']: api.listenerPriority,
        ['active_task_definition']: currentActive,
        bootstrap: json(bootstrap),
        ['origin_verify_secret']: origin,
      }
    : undefined;
  const terraform = (id: string, values: Record<string, Json> | undefined, dependencies: string[], waiting: string) => {
    let planned: TerraformPlan | undefined;
    let blocked: string | undefined;
    const capture = async () => {
      planned = undefined;
      blocked = undefined;
      if (!values) {
        return;
      }
      if (id.endsWith('/prepare')) {
        values['active_task_definition'] =
          (await terraformState(target, stateKey)).outputs.active_task_definition?.value ?? null;
      }
      await options.assertCheckout();
      mkdirSync(options.planDirectory, { recursive: true, mode: 0o700 });
      const base = mkdtempSync(path.join(options.planDirectory, 'wallet-api-'));
      const source = await materializeWalletTerraform(options.checkout, config.revision, path.join(base, 'source'));
      planned = await saveTerraformPlan(target, source, path.join(base, 'root'), stateKey, values);
      const unsafe = planned.changes.filter(
        c => c.actions.includes('delete') && c.address !== 'aws_ecs_task_definition.candidate',
      );
      if (unsafe.length) {
        blocked = 'This API plan deletes infrastructure. Review retirement before applying.';
      }
    };
    return resources.add({
      declaration: {
        id,
        kind: 'terraform',
        phase: 'frontend',
        operation: 'converge',
        dependencies,
        inputs: json({
          accountId: target.accountId,
          region: target.region,
          stateBucket: target.bucket,
          stateKey,
          generation: config.label,
          revision: config.revision,
          profileSha256: config.profileSnapshotSha256,
          profileVersion: config.versionId,
          listenerPriority: api.listenerPriority,
          bootstrap,
          originVersion,
        }),
      },
      observe: async () => {
        await capture();
        const complete = Boolean(planned && !planned.changes.length && !blocked);
        return {
          state: null,
          complete,
          applyGuard: complete ? null : (planned?.priorManagedDigest ?? null),
          ...(!values ? { blocked: waiting } : blocked ? { blocked } : {}),
          delta: json({ terraform: planned ?? null }),
        };
      },
      apply: async () => {
        const delta = options.savedPlan?.nodes.find(n => n.resource.id === id)?.baseline.delta;
        if (!values || !delta || typeof delta !== 'object' || Array.isArray(delta) || !delta.terraform) {
          throw new Error('Save a new wallet API plan with its dependencies complete.');
        }
        await applyTerraformPlan(target, TerraformPlanSchema.parse(delta.terraform), values);
      },
    });
  };
  const prepare = terraform(
    'frontend/account-api/prepare',
    variables,
    [artifact, options.compatibility],
    'Build the account API artifact, then save a new frontend plan.',
  );
  const ready =
    typeof candidate === 'string' &&
    uri === currentImage &&
    state.outputs.profile_sha256?.value === config.profileSnapshotSha256;
  const migration = ready
    ? accountMigration(
        target,
        {
          cluster: bootstrap.cluster_arn,
          taskDefinition: candidate,
          image: uri!,
          schema: `account_${config.label.replaceAll('-', '_')}`,
          profileSha256: config.profileSnapshotSha256,
          profileVersion: config.versionId,
          subnets: bootstrap.subnet_ids,
          securityGroup: bootstrap.security_group_id,
          attempt: api.migrationAttempt,
        },
        path.join(REPO_ROOT, '.deploy-plans', 'account-migrations'),
      )
    : undefined;
  const active = async (): Promise<boolean> => {
    if (!ready || !uri) {
      return false;
    }
    const result = await aws([
      'ecs',
      'describe-services',
      '--cluster',
      bootstrap.cluster_arn,
      '--services',
      `account-gen-${config.label}`,
    ]);
    if (result.failures?.length) {
      if (result.failures.every((f: { reason?: string }) => f.reason === 'MISSING')) {
        return false;
      }
      throw new Error('Cannot read the generation API service.');
    }
    const service = result.services?.[0];
    if (
      !service ||
      service.status !== 'ACTIVE' ||
      service.taskDefinition !== candidate ||
      service.desiredCount !== 1 ||
      service.runningCount !== 1 ||
      service.pendingCount !== 0 ||
      service.deployments?.length !== 1 ||
      service.deployments[0].status !== 'PRIMARY' ||
      service.deployments[0].rolloutState !== 'COMPLETED'
    ) {
      return false;
    }
    const taskArns = (
      await aws([
        'ecs',
        'list-tasks',
        '--cluster',
        bootstrap.cluster_arn,
        '--service-name',
        service.serviceName,
        '--desired-status',
        'RUNNING',
      ])
    ).taskArns;
    if (taskArns?.length !== 1) {
      return false;
    }
    const tasks = await aws(['ecs', 'describe-tasks', '--cluster', bootstrap.cluster_arn, '--tasks', ...taskArns]);
    const task = tasks.tasks?.[0];
    const container = task?.containers?.find((c: { name: string }) => c.name === 'account-service');
    if (
      tasks.failures?.length ||
      task?.taskDefinitionArn !== candidate ||
      container?.image !== uri ||
      container?.imageDigest !== uri.split('@')[1]
    ) {
      return false;
    }
    const response = await fetch(`https://account-gen-${config.label}.staging.zk.money/health`, {
      signal: AbortSignal.timeout(30000),
      cache: 'no-store',
    });
    if (!response.ok) {
      return false;
    }
    const health = await response.json();
    return (
      health.testMode === true &&
      health.deployment?.image === uri &&
      health.deployment?.profileSha256 === config.profileSnapshotSha256 &&
      health.deployment?.versionId === config.versionId &&
      health.deployment?.schema === `account_${config.label.replaceAll('-', '_')}`
    );
  };
  const migrate = resources.add({
    declaration: {
      id: 'frontend/account-api/migrate',
      kind: 'service',
      phase: 'frontend',
      operation: 'converge',
      dependencies: [prepare, options.profileDelivery],
      inputs: json({
        stateKey,
        revision: config.revision,
        profileSha256: config.profileSnapshotSha256,
        attempt: api.migrationAttempt,
      }),
    },
    observe: async () => {
      if (!migration) {
        return {
          state: null,
          complete: false,
          blocked: 'Prepare the API task, then save a new migration plan.',
          delta: json({}),
        };
      }
      if (await active()) {
        return {
          state: null,
          complete: true,
          delta: json({ migration: migration.identity }),
        };
      }
      const result = await migration.inspect();
      return { state: null, complete: result.complete, delta: json({ migration: migration.identity, ...result }) };
    },
    apply: async () => {
      if (!migration) {
        throw new Error('The migration needs the prepared API task.');
      }
      await migration.run();
    },
  });
  const migrated = (await active()) ? { complete: true } : migration ? await migration.inspect() : undefined;
  const activate = terraform(
    'frontend/account-api/activate',
    ready && migrated?.complete && variables ? { ...variables, ['active_task_definition']: candidate } : undefined,
    [migrate],
    'Complete the API migration, then save an activation plan.',
  );
  const healthy = resources.add({
    declaration: {
      id: 'frontend/account-api/ready',
      kind: 'external',
      phase: 'frontend',
      operation: 'read',
      dependencies: [activate],
      inputs: json({
        generation: config.label,
        revision: config.revision,
        profileSha256: config.profileSnapshotSha256,
      }),
    },
    observe: async () => {
      const ready = await active();
      return {
        state: json({ ready }),
        complete: ready,
        recoveryAfter: [activate],
        recoveryStates: [json({ ready: true })],
        delta: json({ url: `https://account-gen-${config.label}.staging.zk.money` }),
      };
    },
  });
  return { id: healthy, close: () => migration?.close() };
}
