import {
  CompleteLifecycleActionCommand,
  DescribeAutoScalingGroupsCommand,
  UpdateAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { describe, expect, it, jest } from '@jest/globals';

import { type FleetClients, drainFleetToZero } from './fleet_infra.js';

function clients(states: Array<Array<{ id: string; state: string }>>) {
  const send = jest.fn((command: unknown) => {
    if (command instanceof DescribeAutoScalingGroupsCommand) {
      const hosts = states.shift() ?? [];
      return Promise.resolve({
        AutoScalingGroups: [
          {
            Instances: hosts.map(host => ({ InstanceId: host.id, LifecycleState: host.state })),
          },
        ],
      });
    }
    return Promise.resolve({});
  });
  return {
    clients: { asg: { send }, cloudMap: {} } as unknown as FleetClients,
    send,
  };
}

describe('drainFleetToZero', () => {
  it('abandons only launch-hook-held instances selected for capacity reduction', async () => {
    const { clients: fleet, send } = clients([
      [
        { id: 'i-held', state: 'Pending:Wait' },
        { id: 'i-live', state: 'InService' },
      ],
      [
        { id: 'i-held', state: 'Pending:Wait' },
        { id: 'i-live', state: 'Terminating:Wait' },
      ],
      [{ id: 'i-live', state: 'Terminating:Proceed' }],
      [],
    ]);
    const logs: string[] = [];

    await expect(
      drainFleetToZero(fleet, 'oxide-tee-staging-v1', 10, line => logs.push(line), 'oxide-registrar', 0),
    ).resolves.toBe(2);

    expect(send.mock.calls.some(([command]) => command instanceof UpdateAutoScalingGroupCommand)).toBe(true);
    const completions = send.mock.calls
      .map(([command]) => command)
      .filter(
        (command): command is CompleteLifecycleActionCommand => command instanceof CompleteLifecycleActionCommand,
      );
    expect(completions).toHaveLength(1);
    expect(completions[0].input).toMatchObject({
      AutoScalingGroupName: 'oxide-tee-staging-v1',
      LifecycleHookName: 'oxide-registrar',
      LifecycleActionResult: 'ABANDON',
      InstanceId: 'i-held',
    });
    expect(logs).toContain('  host i-live: InService -> Terminating:Wait');
  });

  it('does not abandon a registration that reaches service before the drain poll', async () => {
    const { clients: fleet, send } = clients([
      [{ id: 'i-registering', state: 'Pending:Wait' }],
      [{ id: 'i-registering', state: 'InService' }],
      [],
    ]);

    await drainFleetToZero(fleet, 'oxide-tee-staging-v1', 10, () => undefined, 'oxide-registrar', 0);

    expect(send.mock.calls.some(([command]) => command instanceof CompleteLifecycleActionCommand)).toBe(false);
  });
});
