import { type ResolvedCredentials, cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import type { FleetOutputs } from '@oxide/deploy-lib/state.js';

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The Terraform boundary of the per-version fleet (`infra/version`). One state per (deployment env,
 * version) in the account's `oxide-infra-tfstate-<account>` bucket; the deploy passes the sizing and
 * the staged artifact references as variables and reads the fleet handles back from the outputs.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
export const VERSION_INFRA_ROOT = path.join(REPO_ROOT, 'infra', 'version');
export const ADOPT_COMMAND = 'deploy/deploy adopt-fleet';

export interface VersionInfraTarget {
  deploymentEnv: string;
  version: string;
  accountId: string;
  region: string;
  /** The credentials the deploy resolved; Terraform's provider gets them as environment variables. */
  credentials?: ResolvedCredentials;
}

/** The fleet sizing the deployment env profile fixes; a teardown passes it beside the recorded artifacts. */
export interface FleetSizing {
  instanceType: string;
  maxSize: number;
  routerCount: number;
  drainGraceSeconds: number;
  deregisterSettleSeconds: number;
  feeJuiceLowThreshold: number;
  httpsRequired: boolean;
}

/** The staged artifact references `deploy/fleet-stage.sh` produces. */
export interface FleetArtifacts {
  eifS3Key: string;
  eifSha256: string;
  bundleS3Key: string;
  proxyImage: string;
  routerImage: string;
  registrarImage: string;
}

export interface VersionInfraVars extends FleetSizing, FleetArtifacts {
  deploymentEnv: string;
  accountId: string;
  version: string;
  l1PriorityFeeGwei?: string;
}

/** The `fleet` output: the SSM record fields plus the artifact inputs a destroy reads back. */
export type VersionInfraFleet = Omit<FleetOutputs, 'tag'> & FleetArtifacts;

export interface VersionInfraOutputs {
  fleet: VersionInfraFleet;
  enclaveUrl: string;
}

/** Live identifiers of a fleet the SDK path created, gathered by `adopt-fleet`. */
export interface AdoptIds {
  cloudMapServiceId: string;
  launchTemplateId: string;
  albArn: string;
  webAclArn: string;
  targetGroupArn: string;
  httpListenerArn: string;
  httpsListenerArn?: string;
  dnsHostedZoneId?: string;
  dnsHostname?: string;
  taskDefinitionArn: string;
  ecsClusterName: string;
  routerServiceName: string;
  registrarLambdaName: string;
  eventRuleName: string;
  asgName: string;
}

/**
 * Who owns the version's fleet, from the Terraform state and from what exists outside it (a `fleet`
 * SSM record or a live resource under the fleet name).
 *
 * - `terraform`: the state holds every resource of the inventory.
 * - `fresh`: no state and nothing outside it; an apply creates, a destroy has nothing to do.
 * - `unadopted`: no state but a record or a live resource; the SDK path created it. Refused until adopted.
 * - `partial`: a state that lacks part of the inventory; an adoption stopped midway. Refused.
 */
export type FleetOwnership = 'terraform' | 'fresh' | 'unadopted' | 'partial';

/** The resource addresses every fleet has; the HTTPS listener and the record exist only with a certificate. */
export const CORE_ADDRESSES: readonly string[] = [
  'aws_service_discovery_service.tee',
  'aws_launch_template.fleet',
  'aws_lb.fleet',
  'aws_wafv2_web_acl_association.fleet',
  'aws_lb_target_group.fleet',
  'aws_lb_listener.http',
  'aws_ecs_task_definition.router',
  'aws_ecs_service.router',
  'aws_lambda_function.registrar',
  'aws_lambda_permission.registrar_events',
  'aws_cloudwatch_event_rule.registrar',
  'aws_cloudwatch_event_target.registrar',
  'aws_autoscaling_group.fleet',
  'aws_autoscaling_lifecycle_hook.launch',
  'aws_autoscaling_lifecycle_hook.drain',
  'aws_cloudwatch_metric_alarm.registrar_errors',
  'aws_cloudwatch_metric_alarm.alb_5xx',
  'aws_cloudwatch_metric_alarm.discovery_stale',
  'aws_cloudwatch_metric_alarm.fee_juice_low',
];

export function fleetOwnership(managed: readonly string[], liveElsewhere: boolean): FleetOwnership {
  if (managed.length === 0) {
    return liveElsewhere ? 'unadopted' : 'fresh';
  }
  return managed.includes('terraform_data.ownership') || CORE_ADDRESSES.every(a => managed.includes(a))
    ? 'terraform'
    : 'partial';
}

interface RunOpts {
  /** A `fleet` SSM record exists, or a resource under the fleet name exists outside the state. */
  liveElsewhere: boolean;
  log: (msg: string) => void;
}

export function versionStateKey(deploymentEnv: string, version: string): string {
  return `oxide-infra/${deploymentEnv}/versions/${version}/terraform.tfstate`;
}

export function backendConfig(t: VersionInfraTarget): string[] {
  return [
    `-backend-config=bucket=oxide-infra-tfstate-${t.accountId}`,
    `-backend-config=key=${versionStateKey(t.deploymentEnv, t.version)}`,
    `-backend-config=region=${t.region}`,
  ];
}

export function varArgs(v: VersionInfraVars): string[] {
  const pairs: Array<[string, string | number | boolean]> = [
    ['deployment_env', v.deploymentEnv],
    ['account_id', v.accountId],
    ['version_name', v.version],
    ['instance_type', v.instanceType],
    ['max_size', v.maxSize],
    ['router_count', v.routerCount],
    ['drain_grace_seconds', v.drainGraceSeconds],
    ['deregister_settle_seconds', v.deregisterSettleSeconds],
    ['fee_juice_low_threshold', v.feeJuiceLowThreshold],
    ['https_required', v.httpsRequired],
    ['eif_s3_key', v.eifS3Key],
    ['eif_sha256', v.eifSha256],
    ['bundle_s3_key', v.bundleS3Key],
    ['proxy_image', v.proxyImage],
    ['router_image', v.routerImage],
    ['registrar_image', v.registrarImage],
  ];
  if (v.l1PriorityFeeGwei) {
    pairs.push(['l1_priority_fee_gwei', v.l1PriorityFeeGwei]);
  }
  return pairs.flatMap(([name, value]) => ['-var', `${name}=${value}`]);
}

const FLEET_FIELDS = [
  'asgName',
  'launchTemplateId',
  'albArn',
  'albDns',
  'targetGroupArn',
  'cloudMapServiceId',
  'routerServiceName',
  'registrarLambdaName',
  'eventRuleName',
  'eifS3Key',
  'eifSha256',
  'bundleS3Key',
  'proxyImage',
  'routerImage',
  'registrarImage',
] as const;

export function parseVersionInfraOutputs(json: string): VersionInfraOutputs {
  const doc = JSON.parse(json) as Record<string, { value?: unknown } | undefined>;
  const fleet = doc.fleet?.value as Record<string, unknown> | undefined;
  const enclaveUrl = doc.enclave_url?.value;
  if (!fleet || typeof enclaveUrl !== 'string') {
    throw new Error('terraform output lacks the fleet record or the enclave url.');
  }
  for (const field of FLEET_FIELDS) {
    if (typeof fleet[field] !== 'string' || fleet[field] === '') {
      throw new Error(`terraform output fleet.${field} is missing.`);
    }
  }
  return {
    fleet: {
      ...(Object.fromEntries(FLEET_FIELDS.map(f => [f, fleet[f] as string])) as Record<
        (typeof FLEET_FIELDS)[number],
        string
      >),
      dnsHostname: typeof fleet.dnsHostname === 'string' ? fleet.dnsHostname : undefined,
      dnsHostedZoneId: typeof fleet.dnsHostedZoneId === 'string' ? fleet.dnsHostedZoneId : undefined,
    },
    enclaveUrl,
  };
}

/** The version's `fleet` SSM record: the handles a teardown and the load test read, plus the staged tag. */
export function fleetRecord(fleet: VersionInfraFleet, tag: string): FleetOutputs {
  return {
    asgName: fleet.asgName,
    launchTemplateId: fleet.launchTemplateId,
    albArn: fleet.albArn,
    albDns: fleet.albDns,
    targetGroupArn: fleet.targetGroupArn,
    cloudMapServiceId: fleet.cloudMapServiceId,
    routerServiceName: fleet.routerServiceName,
    registrarLambdaName: fleet.registrarLambdaName,
    eventRuleName: fleet.eventRuleName,
    eifS3Key: fleet.eifS3Key,
    eifSha256: fleet.eifSha256,
    tag,
    ...(fleet.dnsHostname ? { dnsHostname: fleet.dnsHostname } : {}),
    ...(fleet.dnsHostedZoneId ? { dnsHostedZoneId: fleet.dnsHostedZoneId } : {}),
  };
}

/** Resource address and import id of every resource the root manages for one adopted fleet. */
export function importPairs(ids: AdoptIds, t: VersionInfraTarget): Array<[string, string]> {
  const prefix = `oxide-tee-${t.deploymentEnv}-${t.version}`;
  const pairs: Array<[string, string]> = [
    ['aws_service_discovery_service.tee', ids.cloudMapServiceId],
    ['aws_launch_template.fleet', ids.launchTemplateId],
    ['aws_lb.fleet', ids.albArn],
    ['aws_wafv2_web_acl_association.fleet', `${ids.webAclArn},${ids.albArn}`],
    ['aws_lb_target_group.fleet', ids.targetGroupArn],
    ['aws_lb_listener.http', ids.httpListenerArn],
  ];
  if (ids.httpsListenerArn) {
    pairs.push(['aws_lb_listener.https[0]', ids.httpsListenerArn]);
  }
  if (ids.dnsHostedZoneId && ids.dnsHostname) {
    pairs.push(['aws_route53_record.fleet[0]', `${ids.dnsHostedZoneId}_${ids.dnsHostname}_A`]);
  }
  pairs.push(
    ['aws_ecs_task_definition.router', ids.taskDefinitionArn],
    ['aws_ecs_service.router', `${ids.ecsClusterName}/${ids.routerServiceName}`],
    ['aws_lambda_function.registrar', ids.registrarLambdaName],
    ['aws_lambda_permission.registrar_events', `${ids.registrarLambdaName}/events-invoke`],
    ['aws_cloudwatch_event_rule.registrar', ids.eventRuleName],
    ['aws_cloudwatch_event_target.registrar', `${ids.eventRuleName}/registrar`],
    ['aws_autoscaling_group.fleet', ids.asgName],
    ['aws_autoscaling_lifecycle_hook.launch', `${ids.asgName}/oxide-registrar`],
    ['aws_autoscaling_lifecycle_hook.drain', `${ids.asgName}/oxide-drain`],
    ['aws_cloudwatch_metric_alarm.registrar_errors', `${prefix}-registrar-errors`],
    ['aws_cloudwatch_metric_alarm.alb_5xx', `${prefix}-alb-5xx`],
    ['aws_cloudwatch_metric_alarm.discovery_stale', `${prefix}-discovery-stale`],
    ['aws_cloudwatch_metric_alarm.fee_juice_low', `${prefix}-fee-juice-low`],
  );
  return pairs;
}

/**
 * The target of every Terraform run for one version: the caller account (the state bucket name) and
 * the credentials the deploy's own SDK clients use, so Terraform and the SDK act as one principal.
 */
export async function resolveVersionInfraTarget(
  deploymentEnv: string,
  version: string,
  region: string,
): Promise<VersionInfraTarget> {
  const credentials = await cliCredentialProvider()();
  const sts = new STSClient({ region, credentials });
  const accountId = (await sts.send(new GetCallerIdentityCommand({}))).Account;
  if (!accountId) {
    throw new Error('STS returned no account id.');
  }
  return { deploymentEnv, version, accountId, region, credentials };
}

/**
 * Create or converge the version's fleet. A fleet that exists outside the state (the SDK path created
 * it) is refused until `adopt-fleet` imports it, so an apply never creates a second fleet beside it.
 */
export function applyVersionInfra(t: VersionInfraTarget, vars: VersionInfraVars, opts: RunOpts): VersionInfraOutputs {
  const tf = terraform(t);
  tf.init(backendConfig(t));
  assertOwned(t, fleetOwnership(tf.stateList(), opts.liveElsewhere));
  opts.log(`terraform apply (${versionStateKey(t.deploymentEnv, t.version)})`);
  tf.run(['apply', '-input=false', '-auto-approve', ...varArgs(vars)]);
  return parseVersionInfraOutputs(tf.capture(['output', '-json']));
}

/**
 * Destroy the version's fleet. The artifact inputs come from the state's own outputs, so a teardown
 * needs no staged artifacts. Returns false when there is nothing to destroy: no state, and nothing
 * live under the fleet name (a `fleet` record alone is a stale row from an interrupted teardown).
 */
export function destroyVersionInfra(t: VersionInfraTarget, sizing: FleetSizing, opts: RunOpts): boolean {
  const tf = terraform(t);
  tf.init(backendConfig(t));
  const ownership = fleetOwnership(tf.stateList(), opts.liveElsewhere);
  if (ownership === 'fresh') {
    return false;
  }
  assertOwned(t, ownership);
  const { fleet } = parseVersionInfraOutputs(tf.capture(['output', '-json']));
  const vars: VersionInfraVars = {
    ...sizing,
    deploymentEnv: t.deploymentEnv,
    accountId: t.accountId,
    version: t.version,
    eifS3Key: fleet.eifS3Key,
    eifSha256: fleet.eifSha256,
    bundleS3Key: fleet.bundleS3Key,
    proxyImage: fleet.proxyImage,
    routerImage: fleet.routerImage,
    registrarImage: fleet.registrarImage,
  };
  opts.log(`terraform destroy (${versionStateKey(t.deploymentEnv, t.version)})`);
  tf.run(['destroy', '-input=false', '-auto-approve', ...varArgs(vars)]);
  return true;
}

export interface AdoptResult {
  imported: string[];
  changes: boolean;
}

/**
 * Import an SDK-created fleet into the version's state and plan the residual. With `scratch` the
 * root is copied to a temporary directory without its S3 backend, so the imports land in a local
 * state there and the plan is a read-only rehearsal that touches neither AWS nor the state bucket.
 */
export function adoptVersionInfra(
  t: VersionInfraTarget,
  vars: VersionInfraVars,
  ids: AdoptIds,
  opts: { log: (msg: string) => void; scratch?: boolean },
): AdoptResult {
  const tf = opts.scratch ? terraform(t, scratchRoot()) : terraform(t);
  tf.init(opts.scratch ? [] : backendConfig(t));
  const managed = new Set(tf.stateList());
  const imported: string[] = [];
  for (const [address, id] of importPairs(ids, t)) {
    if (managed.has(address)) {
      opts.log(`  ${address}: already in state`);
      continue;
    }
    opts.log(`  import ${address} <- ${id}`);
    tf.run(['import', '-input=false', ...varArgs(vars), address, id]);
    imported.push(address);
  }
  const plan = tf.status(['plan', '-input=false', '-detailed-exitcode', ...varArgs(vars)]);
  if (plan !== 0 && plan !== 2) {
    throw new Error(`terraform plan failed (exit ${plan}).`);
  }
  return { imported, changes: plan === 2 };
}

/** A throwaway copy of the root without `backend.s3.tf`, so Terraform keeps its state beside it. */
function scratchRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oxide-version-infra-'));
  for (const name of readdirSync(VERSION_INFRA_ROOT)) {
    const copy =
      (name.endsWith('.tf') && name !== 'backend.s3.tf') || name.endsWith('.tftpl') || name === '.terraform.lock.hcl';
    if (copy) {
      copyFileSync(path.join(VERSION_INFRA_ROOT, name), path.join(dir, name));
    }
  }
  return dir;
}

function assertOwned(t: VersionInfraTarget, ownership: FleetOwnership): void {
  const key = versionStateKey(t.deploymentEnv, t.version);
  if (ownership === 'unadopted') {
    throw new Error(
      `'${t.version}' has a fleet on ${t.deploymentEnv} outside the Terraform state ${key}. Adopt it first:\n` +
        `  ${ADOPT_COMMAND} --deployment-env ${t.deploymentEnv} --version ${t.version} --plan-only\n` +
        `  ${ADOPT_COMMAND} --deployment-env ${t.deploymentEnv} --version ${t.version}\n` +
        'Nothing was changed.',
    );
  }
  if (ownership === 'partial') {
    throw new Error(
      `the Terraform state ${key} holds part of the fleet of '${t.version}'. Complete the adoption:\n` +
        `  ${ADOPT_COMMAND} --deployment-env ${t.deploymentEnv} --version ${t.version}\n` +
        'Nothing was changed.',
    );
  }
}

interface Terraform {
  init(args: string[]): void;
  run(args: string[]): void;
  status(args: string[]): number;
  capture(args: string[]): string;
  stateList(): string[];
}

function terraform(t: VersionInfraTarget, root = VERSION_INFRA_ROOT): Terraform {
  const pluginCache = path.join(VERSION_INFRA_ROOT, '.terraform.plugin-cache');
  mkdirSync(pluginCache, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(t.credentials
      ? {
          AWS_ACCESS_KEY_ID: t.credentials.accessKeyId,
          AWS_SECRET_ACCESS_KEY: t.credentials.secretAccessKey,
          ...(t.credentials.sessionToken ? { AWS_SESSION_TOKEN: t.credentials.sessionToken } : {}),
        }
      : {}),
    TF_DATA_DIR: path.join(root, `.terraform.${t.deploymentEnv}-${t.version}`),
    TF_PLUGIN_CACHE_DIR: pluginCache,
    TF_IN_AUTOMATION: '1',
    TF_INPUT: '0',
    AWS_REGION: t.region,
    AWS_DEFAULT_REGION: t.region,
  };
  const spawn = (args: string[], capture: boolean) =>
    spawnSync('terraform', [`-chdir=${root}`, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    });
  const run = (args: string[]): void => {
    const r = spawn(args, false);
    if (r.status !== 0) {
      throw new Error(`terraform ${args[0]} failed (exit ${r.status ?? 'signal ' + r.signal}).`);
    }
  };
  const capture = (args: string[]): string => {
    const r = spawn(args, true);
    if (r.status !== 0) {
      throw new Error(`terraform ${args[0]} failed (exit ${r.status ?? 'signal ' + r.signal}):\n${r.stderr}`);
    }
    return r.stdout;
  };
  return {
    init: args => run(['init', '-input=false', '-reconfigure', ...args]),
    run,
    status: args => spawn(args, false).status ?? 1,
    capture,
    // `state list` exits 1 on a version that has no state object yet; that is an empty state.
    stateList: () => {
      const r = spawn(['state', 'list'], true);
      if (r.status !== 0 && !/No state file was found/.test(r.stderr)) {
        throw new Error(`terraform state list failed (exit ${r.status ?? 'signal ' + r.signal}):\n${r.stderr}`);
      }
      return (r.status === 0 ? r.stdout : '')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean);
    },
  };
}
