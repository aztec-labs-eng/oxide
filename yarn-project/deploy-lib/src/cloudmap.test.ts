import {
  DeregisterInstanceCommand,
  DiscoverInstancesCommand,
  GetOperationCommand,
  ListInstancesCommand,
  type ServiceDiscoveryClient,
  UpdateInstanceCustomHealthStatusCommand,
} from '@aws-sdk/client-servicediscovery';
import { describe, expect, it } from '@jest/globals';

import { markInstanceHealthy, removeAllInstances, routableTeeAddresses, waitForRoutableInstances } from './cloudmap.js';

describe('router-visible health', () => {
  it('rejects UNKNOWN records even when AWS returns them for a HEALTHY-filtered query', async () => {
    const client = {
      send: (command: unknown): Promise<unknown> => {
        expect(command).toBeInstanceOf(DiscoverInstancesCommand);
        return Promise.resolve({
          Instances: [
            { HealthStatus: 'UNKNOWN', Attributes: { TEE_ADDRESS: '0xUNKNOWN' } },
            { HealthStatus: 'HEALTHY', Attributes: { TEE_ADDRESS: '0xHEALTHY' } },
            { HealthStatus: 'HEALTHY', Attributes: { TEE_ADDRESS: '0xDRAINING', DRAINING: 'true' } },
          ],
        });
      },
    };

    await expect(
      routableTeeAddresses(client as unknown as ServiceDiscoveryClient, 'oxide-tee-staging', 'tee-v2'),
    ).resolves.toEqual(['0xhealthy']);
  });

  it('retries a not-yet-visible health record and requires the update to succeed', async () => {
    let calls = 0;
    const client = {
      send: (command: unknown): Promise<unknown> => {
        expect(command).toBeInstanceOf(UpdateInstanceCustomHealthStatusCommand);
        calls++;
        if (calls === 1) {
          const err = new Error('not visible yet');
          err.name = 'InstanceNotFoundException';
          return Promise.reject(err);
        }
        return Promise.resolve({});
      },
    };

    await expect(
      markInstanceHealthy(client as unknown as ServiceDiscoveryClient, 'srv-1', 'i-1', 2, 0),
    ).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('fails readiness while every discovered instance is UNKNOWN', async () => {
    const client = {
      send: (): Promise<unknown> =>
        Promise.resolve({ Instances: [{ HealthStatus: 'UNKNOWN', Attributes: { TEE_ADDRESS: '0xUNKNOWN' } }] }),
    };

    await expect(
      waitForRoutableInstances(
        client as unknown as ServiceDiscoveryClient,
        'oxide-tee-staging',
        'tee-v2',
        1,
        0,
        () => {},
      ),
    ).rejects.toThrow('0/1 healthy routable instances');
  });
});

describe('removeAllInstances', () => {
  it('enumerates every page before deregistering and waits for every operation', async () => {
    const events: string[] = [];
    const client = {
      send: (command: unknown): Promise<unknown> => {
        if (command instanceof ListInstancesCommand) {
          const token = command.input.NextToken;
          events.push(`list:${token ?? 'first'}`);
          return Promise.resolve(
            token ? { Instances: [{ Id: 'i-c' }] } : { Instances: [{ Id: 'i-a' }, { Id: 'i-b' }], NextToken: 'next' },
          );
        }
        if (command instanceof DeregisterInstanceCommand) {
          const id = command.input.InstanceId!;
          events.push(`remove:${id}`);
          return Promise.resolve({ OperationId: `op-${id}` });
        }
        if (command instanceof GetOperationCommand) {
          events.push(`wait:${command.input.OperationId}`);
          return Promise.resolve({ Operation: { Status: 'SUCCESS' } });
        }
        return Promise.reject(new Error(`unexpected command ${(command as object).constructor.name}`));
      },
    };

    expect(await removeAllInstances(client as unknown as ServiceDiscoveryClient, 'srv-1')).toBe(3);
    expect(events).toEqual([
      'list:first',
      'list:next',
      'remove:i-a',
      'wait:op-i-a',
      'remove:i-b',
      'wait:op-i-b',
      'remove:i-c',
      'wait:op-i-c',
    ]);
  });

  it('treats an already-deleted service as empty', async () => {
    const err = new Error('gone');
    err.name = 'ServiceNotFoundException';
    const client = { send: () => Promise.reject(err) };
    await expect(removeAllInstances(client as unknown as ServiceDiscoveryClient, 'srv-gone')).resolves.toBe(0);
  });
});
