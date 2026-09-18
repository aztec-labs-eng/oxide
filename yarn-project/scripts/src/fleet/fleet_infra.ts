import { type CredentialProvider, cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
  UpdateAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import {
  CloudWatchClient,
  DeleteAlarmsCommand,
  PutCompositeAlarmCommand,
  PutMetricAlarmCommand,
} from '@aws-sdk/client-cloudwatch';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECSClient } from '@aws-sdk/client-ecs';
import { DescribeLoadBalancersCommand, ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';

/**
 * The runtime side of a version's TEE fleet: capacity, the wait for registrations and the alarms
 * that only make sense once the floor is raised. The fleet's resource graph itself is the Terraform
 * root `infra/version` (see `version_infra.ts`); this module never creates or deletes a resource of
 * that graph.
 */

export interface FleetNames {
  asg: string;
  alb: string;
  cloudMapService: string;
  routerService: string;
  registrar: string;
  eventRule: string;
}

export function fleetNames(env: string, version: string): FleetNames {
  return {
    asg: `oxide-tee-${env}-${version}`,
    alb: `oxide-tee-${env}-${version}`,
    cloudMapService: `tee-${version}`,
    routerService: `oxide-tee-router-${env}-${version}`,
    registrar: `oxide-tee-registrar-${env}-${version}`,
    eventRule: `oxide-tee-${env}-${version}-registrar`,
  };
}

export interface FleetClients {
  ec2: EC2Client;
  asg: AutoScalingClient;
  elb: ElasticLoadBalancingV2Client;
  ecs: ECSClient;
  lambda: LambdaClient;
  cloudMap: ServiceDiscoveryClient;
  cw: CloudWatchClient;
}

export function fleetClients(
  region = 'us-east-1',
  credentials: CredentialProvider = cliCredentialProvider(),
): FleetClients {
  const config = { region, credentials };
  return {
    ec2: new EC2Client(config),
    asg: new AutoScalingClient(config),
    elb: new ElasticLoadBalancingV2Client(config),
    ecs: new ECSClient(config),
    lambda: new LambdaClient(config),
    cloudMap: new ServiceDiscoveryClient(config),
    cw: new CloudWatchClient(config),
  };
}

/** Whether a fleet exists under the version's names, whoever created it: the ASG or the ALB. */
export async function fleetExists(c: FleetClients, names: FleetNames): Promise<boolean> {
  const [{ AutoScalingGroups = [] }, albs] = await Promise.all([
    c.asg.send(new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [names.asg] })),
    c.elb.send(new DescribeLoadBalancersCommand({ Names: [names.alb] })).catch(err => {
      if ((err as { name?: string }).name === 'LoadBalancerNotFoundException') {
        return { LoadBalancers: [] };
      }
      throw err;
    }),
  ]);
  return AutoScalingGroups.length > 0 || (albs.LoadBalancers ?? []).length > 0;
}

// ── Capacity ─────────────────────────────────────────────────────────────────

/**
 * Empty the fleet and wait for it to actually be empty, so the next capacity raise launches hosts on
 * the current launch template. An enclave's identity is bound to the image it booted, so a version
 * whose image changed can only converge by replacement — and every termination goes through the
 * drain hook, keeping departing enclaves resolvable for their grace window.
 *
 * Returns the number of hosts retired (0 = nothing to do, no wait performed).
 */
export async function drainFleetToZero(
  c: FleetClients,
  asgName: string,
  timeoutSeconds: number,
  log: (msg: string) => void,
): Promise<number> {
  const live = async (): Promise<string[]> => {
    const { AutoScalingGroups } = await c.asg.send(
      new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asgName] }),
    );
    return (AutoScalingGroups?.[0]?.Instances ?? []).map(i => i.InstanceId!).filter(Boolean);
  };

  const initial = await live();
  if (initial.length === 0) {
    return 0;
  }
  log(`  retiring ${initial.length} host(s) before raising capacity: ${initial.join(' ')}`);
  await setFleetCapacity(c, asgName, 0, 0);

  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = -1;
  while (Date.now() < deadline) {
    const remaining = await live();
    if (remaining.length === 0) {
      log(`  fleet ${asgName} drained.`);
      return initial.length;
    }
    if (remaining.length !== last) {
      log(`  draining: ${remaining.length} host(s) left`);
      last = remaining.length;
    }
    await new Promise(r => setTimeout(r, 15_000));
  }
  throw new Error(
    `fleet ${asgName} still has hosts after ${timeoutSeconds}s. Check the drain agents ` +
      '(journalctl -u oxide-tee-drain) — a stuck termination hook holds an instance until its timeout.',
  );
}

export async function setFleetCapacity(c: FleetClients, asgName: string, min: number, desired?: number): Promise<void> {
  await c.asg.send(
    new UpdateAutoScalingGroupCommand({
      AutoScalingGroupName: asgName,
      MinSize: min,
      ...(desired !== undefined ? { DesiredCapacity: desired } : {}),
    }),
  );
}

/** Wait until at least `count` hosts are InService in the ASG (registrations complete). */
export async function waitForInService(
  c: FleetClients,
  asgName: string,
  count: number,
  timeoutSeconds: number,
  log: (msg: string) => void,
): Promise<void> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = '';
  while (Date.now() < deadline) {
    const { AutoScalingGroups } = await c.asg.send(
      new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asgName] }),
    );
    const instances = AutoScalingGroups?.[0]?.Instances ?? [];
    const inService = instances.filter(i => i.LifecycleState === 'InService').length;
    const pending = instances.filter(i => i.LifecycleState?.startsWith('Pending')).length;
    const line = `  fleet ${asgName}: ${inService}/${count} InService (${pending} registering)`;
    if (line !== last) {
      log(line);
      last = line;
    }
    if (inService >= count) {
      return;
    }
    await new Promise(r => setTimeout(r, 15_000));
  }
  throw new Error(
    `fleet ${asgName}: fewer than ${count} instances reached InService within ${timeoutSeconds}s. ` +
      'Check the registrar lambda logs (/aws/lambda/...) — a failed registration ABANDONs the instance.',
  );
}

// ── Alarms that exist only once the floor is raised ──────────────────────────

/** Per-version alarm names, shared by 04-register (create) and teardown (delete). */
export function fleetAlarmNames(env: string, version: string) {
  const prefix = `oxide-tee-${env}-${version}`;
  return {
    belowFloor: `${prefix}-below-floor`,
    teeRoutable: `${prefix}-tee-routable`,
    teeRoutableCritical: `${prefix}-tee-routable-critical`,
  };
}

/** A version's service metrics in the `Oxide` namespace carry these dimensions (the awsemf base set;
 *  see infra/modules/otel-collector/config.yaml.tftpl). */
function serviceMetricDims(serviceName: string, env: string, version: string) {
  return [
    { Name: 'service.name', Value: serviceName },
    { Name: 'deployment.environment.name', Value: env },
    { Name: 'service.version', Value: version },
  ];
}

/**
 * No routable enclave, as the routers themselves see it. Created by 04-register only after
 * waitForInService, so a first deploy does not page during the up-to-45-minute ramp.
 *
 * TreatMissingData breaching is deliberate: the router exports this gauge every minute even with zero
 * traffic, so a missing datapoint means the version's telemetry is gone (router down, exporter broken,
 * or collector unreachable) — this alarm doubles as the per-version missing-telemetry alert.
 *
 * Known and accepted: on a redeploy of an existing version the alarm already exists, and the deploy
 * drains the fleet to zero before bringing it back. The alarm can fire if that window exceeds its configured
 * duration. Treat it as expected during a long redeploy.
 */
export async function ensureTeeRoutableAlarm(
  c: FleetClients,
  opts: { deploymentEnvName: string; version: string; topicArn: string; teeUnavailableMinutes: number },
): Promise<void> {
  const names = fleetAlarmNames(opts.deploymentEnvName, opts.version);
  await c.cw.send(
    new PutMetricAlarmCommand({
      ActionsEnabled: true,
      AlarmActions: [opts.topicArn],
      OKActions: [opts.topicArn],
      AlarmName: names.teeRoutable,
      AlarmDescription:
        'No healthy non-draining enclave in the fleet, or router telemetry is missing; round-robin requests fail ' +
        'no-tee-routable. Expected during a redeploy of this version. First response: check the ASG and the router ' +
        'service, then the OTel collector if the routers are healthy.',
      Namespace: 'Oxide',
      MetricName: 'oxide.tee_router.target.routable',
      Dimensions: serviceMetricDims('oxide-tee-router', opts.deploymentEnvName, opts.version),
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: opts.teeUnavailableMinutes,
      DatapointsToAlarm: opts.teeUnavailableMinutes,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
    }),
  );
  await c.cw.send(
    new PutCompositeAlarmCommand({
      ActionsEnabled: true,
      AlarmName: names.teeRoutableCritical,
      AlarmDescription: `No healthy non-draining enclave has been available for ${opts.teeUnavailableMinutes} minutes while the telemetry collector remains healthy.`,
      AlarmRule: `ALARM("${names.teeRoutable}") AND OK("oxide-otel-collector-heartbeat-${opts.deploymentEnvName}")`,
    }),
  );
}

/** Created by 04-register once it raises the floor, so an as-yet-unraised fleet (03 leaves it at 0)
 *  doesn't page. 90m tolerance: longer than one full registration cycle including the launch hook
 *  timeout, so a drain/re-up or one slow registration doesn't fire — only sustained failure to hold
 *  the floor does. */
export async function ensureFleetFloorAlarm(
  c: FleetClients,
  opts: { deploymentEnvName: string; version: string; asgName: string; minCapacity: number; topicArn: string },
): Promise<void> {
  await c.cw.send(
    new PutMetricAlarmCommand({
      ActionsEnabled: true,
      AlarmActions: [opts.topicArn],
      OKActions: [opts.topicArn],
      AlarmName: fleetAlarmNames(opts.deploymentEnvName, opts.version).belowFloor,
      AlarmDescription:
        'Fleet below its capacity floor for 90m — registrations are failing faster than replacements land.',
      Namespace: 'AWS/AutoScaling',
      MetricName: 'GroupInServiceInstances',
      Dimensions: [{ Name: 'AutoScalingGroupName', Value: opts.asgName }],
      Statistic: 'Minimum',
      Period: 300,
      EvaluationPeriods: 18,
      Threshold: opts.minCapacity,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'ignore',
    }),
  );
}

/** Delete the 04-register alarms. The composite goes first: CloudWatch refuses to delete an alarm a
 *  composite rule still names. DeleteAlarms ignores names that do not exist. */
export async function deleteRegisterAlarms(c: FleetClients, env: string, version: string): Promise<void> {
  const names = fleetAlarmNames(env, version);
  await c.cw.send(new DeleteAlarmsCommand({ AlarmNames: [names.teeRoutableCritical] }));
  await c.cw.send(new DeleteAlarmsCommand({ AlarmNames: [names.teeRoutable, names.belowFloor] }));
}
