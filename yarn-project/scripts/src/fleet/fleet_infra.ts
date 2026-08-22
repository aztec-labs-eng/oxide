import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
  UpdateAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';

/**
 * Capacity moves on a version's fleet.
 *
 * The fleet's resource graph — ASG, launch template, ALB, router service, registrar Lambda, Cloud Map
 * service, alarms — belongs to the `infra/oxide/version` Terraform root, which creates the group at zero.
 * What lives here is the part that cannot be declarative: capacity is raised only after fleet-launch
 * has approved the version's locally-measured PCR0 on-chain, and hosts are retired by replacement
 * because an enclave's identity is bound to the image it booted.
 *
 * Names are derived from (env, version) so the root, the deploy, and a teardown agree
 * without threading state.
 */

export interface FleetNames {
  asg: string;
  cloudMapService: string;
}

export function fleetNames(env: string, version: string): FleetNames {
  return {
    asg: `oxide-tee-${env}-${version}`,
    cloudMapService: `tee-${version}`,
  };
}

export interface FleetClients {
  asg: AutoScalingClient;
  cloudMap: ServiceDiscoveryClient;
}

export function fleetClients(region = 'us-east-1'): FleetClients {
  const config = { region, credentials: cliCredentialProvider() };
  return {
    asg: new AutoScalingClient(config),
    cloudMap: new ServiceDiscoveryClient(config),
  };
}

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

/**
 * Move the group's floor. The `infra/oxide/version` root holds min_size and desired_capacity in
 * ignore_changes precisely so this write is not reverted by the next apply.
 */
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
