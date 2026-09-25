import type { CredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

import type { DesiredContext } from './context.js';
import { type Json, canonicalJson, digest } from './plan.js';

const exec = promisify(execFile);
const PLUGIN_CACHE = path.join(homedir(), '.terraform.d', 'plugin-cache');
// Terraform does not lock its plugin cache, so two concurrent inits must not share it.
let initQueue: Promise<unknown> = Promise.resolve();
const TargetPin = z.strictObject({
  accountId: z.string().regex(/^[0-9]{12}$/),
  region: z.string(),
  bucket: z.string(),
});
export interface TerraformTarget extends z.infer<typeof TargetPin> {
  credentials: CredentialProvider;
}

export function oxideTerraformTarget(context: DesiredContext): TerraformTarget {
  return {
    ...context.spec.aws,
    bucket: `oxide-infra-tfstate-${context.spec.aws.accountId}`,
    credentials: context.credentials,
  };
}

function targetPin(target: TerraformTarget) {
  return TargetPin.parse({ accountId: target.accountId, region: target.region, bucket: target.bucket });
}

async function assertTarget(target: TerraformTarget) {
  const sts = new STSClient({ region: target.region, credentials: target.credentials });
  const identity = await sts.send(new GetCallerIdentityCommand({})).finally(() => sts.destroy());
  if (identity.Account !== target.accountId) {
    throw new Error('Terraform credentials select a different AWS account.');
  }
}

const StatePin = z.strictObject({ lineage: z.string(), serial: z.number().int(), sha256: z.string() }).nullable();
export const TerraformPlanSchema = z.strictObject({
  target: TargetPin,
  root: z.string(),
  binary: z.string(),
  binarySha256: z.string(),
  configurationDigest: z.string(),
  version: z.string(),
  stateKey: z.string(),
  before: StatePin,
  priorManagedDigest: z.string(),
  changes: z.array(z.strictObject({ address: z.string(), actions: z.array(z.string()) })),
  variablesDigest: z.string(),
});
export type TerraformPlan = z.infer<typeof TerraformPlanSchema>;

interface TerraformDocument {
  terraform_version: string;
  prior_state?: { values?: TerraformValues };
  resource_changes?: { address: string; mode: string; change: { actions: string[] } }[];
}
interface TerraformValues {
  root_module?: { resources?: { address: string; mode: string; values: Json }[]; child_modules?: unknown[] };
}

function managedDigest(values?: TerraformValues): string {
  if (values?.root_module?.child_modules?.length) {
    throw new Error('The saved-plan boundary requires a flat Terraform root.');
  }
  return digest(
    (values?.root_module?.resources ?? [])
      .filter(r => r.mode === 'managed')
      .map(r => ({
        address: r.address,
        values:
          r.address === 'aws_autoscaling_group.fleet' &&
          r.values &&
          typeof r.values === 'object' &&
          !Array.isArray(r.values)
            ? Object.fromEntries(
                Object.entries(r.values).filter(([key]) => !['min_size', 'desired_capacity'].includes(key)),
              )
            : r.values,
      }))
      .sort((a, b) => a.address.localeCompare(b.address)),
  );
}

function configurationDigest(root: string): string {
  return digest(
    readdirSync(root)
      .filter(
        name =>
          name.endsWith('.tf') ||
          name.endsWith('.tftpl') ||
          name === '.terraform.lock.hcl' ||
          name === 'inputs.tfvars.json',
      )
      .sort()
      .map(name => [
        name,
        createHash('sha256')
          .update(readFileSync(path.join(root, name)))
          .digest('hex'),
      ]),
  );
}

export async function terraformState(
  target: TerraformTarget,
  stateKey: string,
): Promise<{
  pin: z.infer<typeof StatePin>;
  addresses: string[];
  outputs: Record<string, { value: Json }>;
  ids: Record<string, string>;
}> {
  const s3 = new S3Client({ region: target.region, credentials: target.credentials });
  try {
    const result = await s3.send(
      new GetObjectCommand({ Bucket: target.bucket, Key: stateKey, ExpectedBucketOwner: target.accountId }),
    );
    if (!result.Body) {
      throw new Error('Terraform state object has no body.');
    }
    const bytes = await result.Body.transformToString();
    const state = JSON.parse(bytes);
    if (typeof state.lineage !== 'string' || !Number.isInteger(state.serial) || !Array.isArray(state.resources)) {
      throw new Error('Invalid Terraform state.');
    }
    return {
      pin: { lineage: state.lineage, serial: state.serial, sha256: createHash('sha256').update(bytes).digest('hex') },
      addresses: state.resources
        .filter((r: { mode: string }) => r.mode === 'managed')
        .flatMap((r: { type: string; name: string; instances: { index_key?: string | number }[] }) =>
          r.instances.map(
            instance =>
              `${r.type}.${r.name}${instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`}`,
          ),
        ),
      outputs: state.outputs ?? {},
      ids: Object.fromEntries(
        state.resources
          .filter((r: { mode: string }) => r.mode === 'managed')
          .flatMap(
            (r: {
              type: string;
              name: string;
              instances: { index_key?: string | number; attributes?: { id?: string } }[];
            }) =>
              r.instances.map(instance => [
                `${r.type}.${r.name}${instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`}`,
                instance.attributes?.id ?? '',
              ]),
          ),
      ),
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'NoSuchKey') {
      return { pin: null, addresses: [], outputs: {}, ids: {} };
    }
    throw error;
  } finally {
    s3.destroy();
  }
}

export function terraformRunner(target: TerraformTarget, root: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_REGION: target.region,
    AWS_DEFAULT_REGION: target.region,
    TF_DATA_DIR: path.join(root, '.terraform'),
    TF_IN_AUTOMATION: '1',
    TF_CLI_CONFIG_FILE: '/dev/null',
    TF_PLUGIN_CACHE_DIR: PLUGIN_CACHE,
    TF_INPUT: '0',
    TF_WORKSPACE: 'default',
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('TF_CLI_ARGS') || key.startsWith('TF_VAR_') || key === 'AWS_PROFILE') {
      delete env[key];
    }
  }
  mkdirSync(PLUGIN_CACHE, { recursive: true });
  return async (args: string[]) => {
    const run = async () => {
      const credentials = await target.credentials();
      return (
        await exec('terraform', [`-chdir=${root}`, ...args], {
          env: {
            ...env,
            AWS_ACCESS_KEY_ID: credentials.accessKeyId,
            AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
            AWS_SESSION_TOKEN: credentials.sessionToken ?? '',
          },
          maxBuffer: 32 * 1024 * 1024,
        })
      ).stdout;
    };
    try {
      if (args[0] !== 'init') {
        return await run();
      }
      const result = initQueue.then(run);
      initQueue = result.catch(() => undefined);
      return await result;
    } catch {
      throw new Error(`Terraform ${args[0]} failed for ${path.basename(root)}. No replacement plan was applied.`);
    }
  };
}

export async function saveTerraformPlan(
  target: TerraformTarget,
  source: string,
  root: string,
  stateKey: string,
  variables: Record<string, Json>,
): Promise<TerraformPlan> {
  await assertTarget(target);
  mkdirSync(root, { recursive: false, mode: 0o700 });
  for (const name of readdirSync(source)) {
    if (name.endsWith('.tf') || name.endsWith('.tftpl') || name === '.terraform.lock.hcl') {
      copyFileSync(path.join(source, name), path.join(root, name));
    }
  }
  writeFileSync(path.join(root, 'inputs.tfvars.json'), canonicalJson(variables), { mode: 0o600, flag: 'wx' });
  const run = terraformRunner(target, root);
  await run([
    'init',
    '-input=false',
    '-lockfile=readonly',
    `-backend-config=bucket=${target.bucket}`,
    `-backend-config=key=${stateKey}`,
    `-backend-config=region=${target.region}`,
  ]);
  if ((await run(['workspace', 'show'])).trim() !== 'default') {
    throw new Error('Terraform must use the default workspace.');
  }
  const before = (await terraformState(target, stateKey)).pin;
  const binary = path.join(root, 'apply.tfplan');
  await run(['plan', '-input=false', '-lock=false', '-var-file=inputs.tfvars.json', `-out=${binary}`]);
  if (digest(before) !== digest((await terraformState(target, stateKey)).pin)) {
    throw new Error('Terraform state changed during planning. Save a new plan.');
  }
  const doc = JSON.parse(await run(['show', '-json', binary])) as TerraformDocument;
  const changes = (doc.resource_changes ?? [])
    .filter(r => r.mode === 'managed' && !r.change.actions.every(a => a === 'no-op'))
    .map(r => ({ address: r.address, actions: r.change.actions }));
  writeFileSync(path.join(root, 'review.json'), JSON.stringify(doc, null, 2), { mode: 0o600, flag: 'wx' });
  writeFileSync(path.join(root, 'review.txt'), await run(['show', '-no-color', binary]), { mode: 0o600, flag: 'wx' });
  return {
    target: targetPin(target),
    root,
    binary,
    binarySha256: createHash('sha256').update(readFileSync(binary)).digest('hex'),
    configurationDigest: configurationDigest(root),
    version: doc.terraform_version,
    stateKey,
    before,
    priorManagedDigest: managedDigest(doc.prior_state?.values),
    changes,
    variablesDigest: digest(variables),
  };
}

export async function applyTerraformPlan(
  target: TerraformTarget,
  plan: TerraformPlan,
  variables: Record<string, Json>,
): Promise<void> {
  if (digest(targetPin(target)) !== digest(plan.target)) {
    throw new Error('The Terraform account, region or backend changed. Save a new plan.');
  }
  await assertTarget(target);
  if (
    configurationDigest(plan.root) !== plan.configurationDigest ||
    createHash('sha256').update(readFileSync(plan.binary)).digest('hex') !== plan.binarySha256 ||
    digest(variables) !== plan.variablesDigest
  ) {
    throw new Error('The Terraform configuration, variables or binary plan changed. Save a new plan.');
  }
  const current = await terraformState(target, plan.stateKey);
  if (digest(current.pin) !== digest(plan.before)) {
    throw new Error('Terraform state changed after planning. Save a new residual plan.');
  }
  const run = terraformRunner(target, plan.root);
  await run([
    'init',
    '-reconfigure',
    '-input=false',
    '-lockfile=readonly',
    `-backend-config=bucket=${target.bucket}`,
    `-backend-config=key=${plan.stateKey}`,
    `-backend-config=region=${target.region}`,
  ]);
  if ((await run(['workspace', 'show'])).trim() !== 'default') {
    throw new Error('Terraform must use the default workspace.');
  }
  const version = JSON.parse(await run(['version', '-json'])).terraform_version;
  if (version !== plan.version) {
    throw new Error('The Terraform executable changed after planning.');
  }
  const refresh = path.join(plan.root, 'refresh.tfplan');
  await run([
    'plan',
    '-refresh-only',
    '-lock=false',
    '-input=false',
    '-var-file=inputs.tfvars.json',
    `-out=${refresh}`,
  ]);
  const observed = JSON.parse(await run(['show', '-json', refresh])) as TerraformDocument;
  if (managedDigest(observed.prior_state?.values) !== plan.priorManagedDigest) {
    throw new Error('AWS resources changed after planning. Save a new plan before applying.');
  }
  await run(['apply', '-input=false', plan.binary]);
}
