import {
  AutoScalingClient,
  CompleteLifecycleActionCommand,
  DescribeAutoScalingGroupsCommand,
  RecordLifecycleActionHeartbeatCommand,
  SetInstanceHealthCommand,
} from '@aws-sdk/client-auto-scaling';
import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';

import type { FleetCloud, Lifecycle, ObservedInstance } from './fleet_coordinator.js';

const INSTANCE = /^i-[0-9a-f]+$/;

/** Always derives release, lifecycle, and network address from AWS reads, never event bodies. */
export class AwsFleetCloud implements FleetCloud {
  constructor(
    private readonly scaling: AutoScalingClient,
    private readonly ec2: EC2Client,
    private readonly groups: ReadonlyMap<string, string>, // ASG name -> reviewed release ID
  ) {}

  async list(): Promise<ObservedInstance[]> {
    const names = [...this.groups.keys()];
    if (names.length === 0) return [];
    const pending: { id: string; asgName: string; lifecycle: Lifecycle }[] = [];
    let token: string | undefined;
    do {
      const page = await this.scaling.send(
        new DescribeAutoScalingGroupsCommand({
          AutoScalingGroupNames: names,
          NextToken: token,
        }),
      );
      for (const group of page.AutoScalingGroups ?? []) {
        if (!group.AutoScalingGroupName || !this.groups.has(group.AutoScalingGroupName)) continue;
        for (const member of group.Instances ?? []) {
          if (!member.InstanceId || !INSTANCE.test(member.InstanceId)) continue;
          const lifecycle = member.LifecycleState as Lifecycle;
          if (
            !['Pending:Wait', 'Pending:Proceed', 'InService', 'Terminating:Wait', 'Terminating:Proceed'].includes(
              lifecycle,
            )
          ) {
            continue;
          }
          pending.push({ id: member.InstanceId, asgName: group.AutoScalingGroupName, lifecycle });
        }
      }
      token = page.NextToken;
    } while (token);
    const byId = new Map<string, { ip: string; releaseId: string }>();
    for (let i = 0; i < pending.length; i += 100) {
      const ids = pending.slice(i, i + 100).map(item => item.id);
      const page = await this.ec2.send(new DescribeInstancesCommand({ InstanceIds: ids }));
      for (const reservation of page.Reservations ?? [])
        for (const instance of reservation.Instances ?? []) {
          const releaseId = instance.Tags?.find(tag => tag.Key === 'ReleaseId')?.Value;
          if (instance.InstanceId && instance.PrivateIpAddress && releaseId) {
            byId.set(instance.InstanceId, { ip: instance.PrivateIpAddress, releaseId });
          }
        }
    }
    return pending.map(item => {
      const ec2 = byId.get(item.id);
      // Preserve incomplete AWS observations so the coordinator can explicitly
      // ABANDON a launch rather than leaving its hook waiting for an hour.
      return {
        instanceId: item.id,
        asgName: item.asgName,
        releaseId: ec2?.releaseId ?? '',
        privateIp: ec2?.ip ?? '',
        lifecycle: item.lifecycle,
      };
    });
  }

  async describe(instanceId: string): Promise<ObservedInstance | undefined> {
    if (!INSTANCE.test(instanceId)) throw new Error('invalid event instance ID');
    return (await this.list()).find(instance => instance.instanceId === instanceId);
  }

  async heartbeat(instance: ObservedInstance, hook: 'tee-admission' | 'tee-drain'): Promise<void> {
    await this.scaling.send(
      new RecordLifecycleActionHeartbeatCommand({
        AutoScalingGroupName: instance.asgName,
        LifecycleHookName: hook,
        InstanceId: instance.instanceId,
      }),
    );
  }

  async complete(
    instance: ObservedInstance,
    hook: 'tee-admission' | 'tee-drain',
    result: 'CONTINUE' | 'ABANDON',
  ): Promise<void> {
    await this.scaling.send(
      new CompleteLifecycleActionCommand({
        AutoScalingGroupName: instance.asgName,
        LifecycleHookName: hook,
        InstanceId: instance.instanceId,
        LifecycleActionResult: result,
      }),
    );
  }

  async replace(instance: ObservedInstance): Promise<void> {
    await this.scaling.send(
      new SetInstanceHealthCommand({
        InstanceId: instance.instanceId,
        HealthStatus: 'Unhealthy',
        ShouldRespectGracePeriod: false,
      }),
    );
  }
}
