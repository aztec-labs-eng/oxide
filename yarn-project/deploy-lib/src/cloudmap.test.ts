import {
  DeregisterInstanceCommand,
  GetOperationCommand,
  ListInstancesCommand,
  type ServiceDiscoveryClient,
} from '@aws-sdk/client-servicediscovery';
import { describe, expect, it } from '@jest/globals';

import { removeAllInstances } from './cloudmap.js';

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
