import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import type { FleetOutputs, VersionState } from '@oxide/deploy-lib/state.js';

import { DescribeLaunchTemplateVersionsCommand } from '@aws-sdk/client-ec2';
import { DescribeServicesCommand, DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { DescribeListenersCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { GetFunctionCommand } from '@aws-sdk/client-lambda';

import { type FleetClients, fleetClients } from '../fleet/fleet_infra.js';
import {
  type AdoptIds,
  type FleetArtifacts,
  type VersionInfraVars,
  adoptVersionInfra,
  resolveVersionInfraTarget,
} from '../fleet/version_infra.js';
import { parseAdoptFleetArgs } from './cli_args.js';
import { requireTools, withVersionState } from './guards.js';

const DEFAULT_REGION = 'us-east-1';

/**
 * Bring a fleet the SDK path created under the Terraform root `infra/version`. The version's `fleet`
 * SSM record names the resources; the live launch template, router task definition and registrar
 * function give the artifact inputs, so the plan after the imports carries no artifact change.
 * Adoption writes state only: zero creates, zero destroys, zero replacements. `--plan-only` writes
 * nothing at all and prints the plan from a scratch state.
 */
export async function adoptFleet(args: readonly string[]): Promise<void> {
  const a = parseAdoptFleetArgs(args);
  requireTools(['terraform']);
  const state = await withVersionState(args, {
    version: a.version,
    banner: deploymentEnv =>
      `oxide adopt-fleet: deploymentEnv=${deploymentEnv} version=${a.version}${a.planOnly ? ' (plan only)' : ''}`,
  });
  const recorded = await state.getFleet();
  if (!recorded) {
    throw new Error(`'${a.version}' has no fleet record on ${state.deploymentEnv}; nothing to adopt.`);
  }
  const clients = fleetClients(DEFAULT_REGION);
  const shared = await state.fleetShared();
  const [ids, artifacts, target] = await Promise.all([
    adoptIds(clients, state, recorded, shared.ecsCluster, shared.webAclArn, {
      hostedZoneId: shared.hostedZoneId,
      domainName: shared.domainName,
    }),
    liveArtifacts(clients, recorded, shared.ecsCluster),
    resolveVersionInfraTarget(state.deploymentEnv, a.version, DEFAULT_REGION),
  ]);
  const profile = profileFor(state.deploymentEnv).teeFleet;
  const vars: VersionInfraVars = {
    deploymentEnv: state.deploymentEnv,
    accountId: target.accountId,
    version: a.version,
    instanceType: process.env.OXIDE_FLEET_INSTANCE_TYPE ?? profile.instanceType,
    maxSize: profile.maxSize,
    routerCount: profile.routerCount,
    drainGraceSeconds: profile.drainGraceSeconds,
    deregisterSettleSeconds: profile.deregisterSettleSeconds,
    feeJuiceLowThreshold: profile.feeJuiceLowThreshold,
    httpsRequired: profile.httpsRequired,
    ...artifacts,
  };
  console.log(`Fleet ${recorded.asgName}: ${artifacts.eifS3Key}, router ${artifacts.routerImage}`);
  if (!ids.httpsListenerArn && shared.certificateArn && shared.hostedZoneId && shared.domainName) {
    console.log(
      'CAUTION: the account publishes the HTTPS handles but this ALB serves plaintext only. The residual plan ' +
        'adds the HTTPS listener and the record and then refuses plaintext; the next 03-enclave-fleet apply performs it.',
    );
  }
  const result = adoptVersionInfra(target, vars, ids, { log: console.log, scratch: a.planOnly });
  console.log(
    `${a.planOnly ? 'Rehearsed' : 'Imported'} ${result.imported.length} resource(s). ` +
      (result.changes
        ? 'The plan above is the residual; the next 03-enclave-fleet apply converges it.'
        : 'The plan is empty.'),
  );
}

async function adoptIds(
  c: FleetClients,
  state: VersionState,
  fleet: FleetOutputs,
  ecsCluster: string,
  webAclArn: string,
  dns: { hostedZoneId?: string; domainName?: string },
): Promise<AdoptIds> {
  const [{ Listeners = [] }, { services = [] }] = await Promise.all([
    c.elb.send(new DescribeListenersCommand({ LoadBalancerArn: fleet.albArn })),
    c.ecs.send(new DescribeServicesCommand({ cluster: ecsCluster, services: [fleet.routerServiceName] })),
  ]);
  const http = Listeners.find(l => l.Port === 80)?.ListenerArn;
  const https = Listeners.find(l => l.Port === 443)?.ListenerArn;
  const service = services.find(s => s.status === 'ACTIVE');
  if (!http) {
    throw new Error(`ALB ${fleet.albArn} has no HTTP listener.`);
  }
  if (!service?.taskDefinition) {
    throw new Error(`router service ${fleet.routerServiceName} is not active in ${ecsCluster}.`);
  }
  const hostedZoneId = fleet.dnsHostedZoneId ?? dns.hostedZoneId;
  const hostname = fleet.dnsHostname ?? (dns.domainName ? `${state.version}.${dns.domainName}` : undefined);
  if (https && !(hostedZoneId && hostname)) {
    throw new Error(`ALB ${fleet.albArn} serves HTTPS but no DNS zone or hostname is known for its record.`);
  }
  return {
    cloudMapServiceId: fleet.cloudMapServiceId,
    launchTemplateId: fleet.launchTemplateId,
    albArn: fleet.albArn,
    webAclArn,
    targetGroupArn: fleet.targetGroupArn,
    httpListenerArn: http,
    httpsListenerArn: https,
    dnsHostedZoneId: https ? hostedZoneId : undefined,
    dnsHostname: https ? hostname : undefined,
    taskDefinitionArn: service.taskDefinition,
    ecsClusterName: ecsCluster,
    routerServiceName: fleet.routerServiceName,
    registrarLambdaName: fleet.registrarLambdaName,
    eventRuleName: fleet.eventRuleName,
    asgName: fleet.asgName,
  };
}

/** Parse the `KEY=value` lines the host boot config carries. */
export function parseHostUserData(userData: string): Record<string, string> {
  const entries = userData
    .split('\n')
    .map(line => /^([A-Z0-9_]+)=(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(m => [m[1], m[2]] as const);
  const bundle = /aws s3 cp s3:\/\/[^/]+\/(\S+) \/tmp\/boot-bundle\.tar\.gz/.exec(userData);
  return { ...Object.fromEntries(entries), ...(bundle ? { BUNDLE_S3_KEY: bundle[1] } : {}) };
}

/** The artifact inputs as the live resources carry them; the record's EIF fields must agree. */
async function liveArtifacts(c: FleetClients, fleet: FleetOutputs, ecsCluster: string): Promise<FleetArtifacts> {
  const [{ LaunchTemplateVersions = [] }, { services = [] }, fn] = await Promise.all([
    c.ec2.send(
      new DescribeLaunchTemplateVersionsCommand({ LaunchTemplateId: fleet.launchTemplateId, Versions: ['$Latest'] }),
    ),
    c.ecs.send(new DescribeServicesCommand({ cluster: ecsCluster, services: [fleet.routerServiceName] })),
    c.lambda.send(new GetFunctionCommand({ FunctionName: fleet.registrarLambdaName })),
  ]);
  const raw = LaunchTemplateVersions[0]?.LaunchTemplateData?.UserData;
  if (!raw) {
    throw new Error(`launch template ${fleet.launchTemplateId} has no user data.`);
  }
  const boot = parseHostUserData(Buffer.from(raw, 'base64').toString('utf8'));
  const eifUri = boot.EIF_S3_URI ?? '';
  const eifS3Key = eifUri.replace(/^s3:\/\/[^/]+\//, '');
  const taskDefinitionArn = services.find(s => s.status === 'ACTIVE')?.taskDefinition;
  if (!taskDefinitionArn) {
    throw new Error(`router service ${fleet.routerServiceName} is not active in ${ecsCluster}.`);
  }
  const { taskDefinition } = await c.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: taskDefinitionArn }));
  const routerImage = taskDefinition?.containerDefinitions?.find(d => d.name === 'router')?.image;
  const registrarImage = fn.Code?.ImageUri;
  const missing = Object.entries({
    EIF_S3_URI: eifS3Key,
    EIF_SHA256: boot.EIF_SHA256,
    PROXY_IMAGE_URI: boot.PROXY_IMAGE_URI,
    BUNDLE_S3_KEY: boot.BUNDLE_S3_KEY,
    routerImage,
    registrarImage,
  })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(`the live fleet lacks ${missing.join(', ')}; the artifact inputs cannot be recovered.`);
  }
  if (eifS3Key !== fleet.eifS3Key || boot.EIF_SHA256 !== fleet.eifSha256) {
    throw new Error(
      `the fleet record names EIF ${fleet.eifS3Key} (${fleet.eifSha256}) but the launch template boots ` +
        `${eifS3Key} (${boot.EIF_SHA256}); repair the record before the adoption.`,
    );
  }
  return {
    eifS3Key,
    eifSha256: boot.EIF_SHA256!,
    bundleS3Key: boot.BUNDLE_S3_KEY!,
    proxyImage: boot.PROXY_IMAGE_URI!,
    routerImage: routerImage!,
    registrarImage: registrarImage!,
  };
}
