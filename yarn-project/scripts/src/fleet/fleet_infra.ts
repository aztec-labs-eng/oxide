import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import {
  AutoScalingClient,
  CompleteLifecycleActionCommand,
  DescribeAutoScalingGroupsCommand,
  UpdateAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';

export interface FleetNames {
  asg: string;
  cloudMapService: string;
  launchHook: string;
}

export function fleetNames(env: string, version: string): FleetNames {
  return {
    asg: `oxide-tee-${env}-${version}`,
    cloudMapService: `tee-${version}`,
    launchHook: 'oxide-registrar',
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
  launchHookName = 'oxide-registrar',
  pollMilliseconds = 15_000,
): Promise<number> {
  type Host = { id: string; state: string };
  const live = async (): Promise<Host[]> => {
    const { AutoScalingGroups } = await c.asg.send(
      new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asgName] }),
    );
    return (AutoScalingGroups?.[0]?.Instances ?? []).flatMap(i =>
      i.InstanceId ? [{ id: i.InstanceId, state: i.LifecycleState ?? 'unknown' }] : [],
    );
  };

  const initial = await live();
  if (initial.length === 0) {
    return 0;
  }
  const retiring = new Set(initial.map(host => host.id));
  log(`  retiring ${initial.length} host(s) before raising capacity: ${[...retiring].join(' ')}`);
  for (const host of initial) {
    log(`  host ${host.id}: ${host.state}`);
  }
  await setFleetCapacity(c, asgName, 0, 0);

  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = -1;
  let lastRemaining: Host[] = initial;
  const priorStates = new Map(initial.map(host => [host.id, host.state]));
  const releasedLaunchHolds = new Set<string>();
  while (Date.now() < deadline) {
    const remaining = await live();
    lastRemaining = remaining;
    if (remaining.length === 0) {
      log(`  fleet ${asgName} drained.`);
      return initial.length;
    }
    for (const host of remaining) {
      const prior = priorStates.get(host.id);
      if (prior !== host.state) {
        log(`  host ${host.id}: ${prior ?? 'new'} -> ${host.state}`);
        priorStates.set(host.id, host.state);
      }
    }

    const heldLaunches = remaining.filter(
      host => retiring.has(host.id) && host.state === 'Pending:Wait' && !releasedLaunchHolds.has(host.id),
    );
    for (const host of heldLaunches) {
      log(`  host ${host.id}: abandoning ${launchHookName} launch hold for requested capacity reduction.`);
      try {
        await c.asg.send(
          new CompleteLifecycleActionCommand({
            AutoScalingGroupName: asgName,
            LifecycleHookName: launchHookName,
            LifecycleActionResult: 'ABANDON',
            InstanceId: host.id,
          }),
        );
        releasedLaunchHolds.add(host.id);
      } catch (err) {
        const refreshed = await live();
        const current = refreshed.find(candidate => candidate.id === host.id);
        if (!current || current.state !== 'Pending:Wait') {
          releasedLaunchHolds.add(host.id);
          log(`  host ${host.id}: launch hold completed concurrently (${current?.state ?? 'removed'}).`);
          continue;
        }
        throw err;
      }
    }
    if (remaining.length !== last) {
      log(`  draining: ${remaining.length} host(s) left`);
      last = remaining.length;
    }
    await new Promise(r => setTimeout(r, pollMilliseconds));
  }
  throw new Error(
    `fleet ${asgName} still has hosts after ${timeoutSeconds}s: ` +
      `${lastRemaining.map(host => `${host.id}=${host.state}`).join(', ')}. ` +
      'Check the reported lifecycle states and drain-agent logs (journalctl -u oxide-tee-drain).',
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
