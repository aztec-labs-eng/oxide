import {
  DescribeInstancesCommand,
  EC2Client,
  RunInstancesCommand,
  waitUntilInstanceRunning,
} from '@aws-sdk/client-ec2';

/**
 * Per-version deploy hosts. There is no standing host: the bootstrap provisions a launch template and
 * a deploy launches from it on demand, tagged so the next run of the same step finds it again.
 */

/** The one running instance tagged `Name=<nameTag>`, if any. */
export async function findRunningHost(ec2: EC2Client, nameTag: string): Promise<string | undefined> {
  const res = await ec2.send(
    new DescribeInstancesCommand({
      Filters: [
        { Name: 'tag:Name', Values: [nameTag] },
        { Name: 'instance-state-name', Values: ['running'] },
      ],
    }),
  );
  for (const reservation of res.Reservations ?? []) {
    for (const instance of reservation.Instances ?? []) {
      if (instance.InstanceId) {
        return instance.InstanceId;
      }
    }
  }
  return undefined;
}

export interface LaunchHostOpts {
  launchTemplateId: string;
  /** How this step rediscovers the host on a later run, so a replacement is transparent. */
  nameTag: string;
  /** `oxide:tier` value, which the infra's cost + inventory queries group on. */
  tier: string;
}

/** Launch one instance from a launch template and wait for the `running` state. */
export async function launchHost(ec2: EC2Client, opts: LaunchHostOpts): Promise<string> {
  const res = await ec2.send(
    new RunInstancesCommand({
      LaunchTemplate: { LaunchTemplateId: opts.launchTemplateId },
      MinCount: 1,
      MaxCount: 1,
      TagSpecifications: [
        {
          ResourceType: 'instance',
          Tags: [
            { Key: 'Name', Value: opts.nameTag },
            { Key: 'oxide:tier', Value: opts.tier },
          ],
        },
      ],
    }),
  );
  const instanceId = res.Instances?.[0]?.InstanceId;
  if (!instanceId) {
    throw new Error(`run-instances from template ${opts.launchTemplateId} returned no instance id.`);
  }
  await waitUntilInstanceRunning({ client: ec2, maxWaitTime: 600 }, { InstanceIds: [instanceId] });
  return instanceId;
}

export async function publicIpOf(ec2: EC2Client, instanceId: string): Promise<string | undefined> {
  const res = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
  return res.Reservations?.[0]?.Instances?.[0]?.PublicIpAddress;
}
