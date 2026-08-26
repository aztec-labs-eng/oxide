import {
  DeleteNetworkInterfaceCommand,
  DescribeNetworkInterfacesCommand,
  type EC2Client,
  type NetworkInterface,
  type NetworkInterfaceStatus,
} from '@aws-sdk/client-ec2';
import { describe, expect, it } from '@jest/globals';

import { reclaimLambdaEnis } from './lambda_eni.js';

const FUNCTION = 'oxide-resolver-gateway-staging';

function lambdaEni(id: string, status: NetworkInterfaceStatus): NetworkInterface {
  return {
    NetworkInterfaceId: id,
    InterfaceType: 'lambda',
    Status: status,
    Description: `AWS Lambda VPC ENI-${FUNCTION}-4f2c`,
  };
}

/** Replays one Describe result per call, then repeats the last one. */
function clientOver(pages: NetworkInterface[][], deleted: string[] = []): EC2Client {
  let call = 0;
  return {
    send: (command: unknown): Promise<unknown> => {
      if (command instanceof DescribeNetworkInterfacesCommand) {
        const page = pages[Math.min(call++, pages.length - 1)];
        return Promise.resolve({ NetworkInterfaces: page });
      }
      if (command instanceof DeleteNetworkInterfaceCommand) {
        deleted.push(command.input.NetworkInterfaceId!);
        return Promise.resolve({});
      }
      return Promise.reject(new Error('unexpected command'));
    },
  } as unknown as EC2Client;
}

describe('reclaimLambdaEnis', () => {
  const opts = { securityGroupId: 'sg-1', functionName: FUNCTION, pollMs: 0, log: () => {} };

  it('returns without deleting when the group holds nothing', async () => {
    const deleted: string[] = [];
    await expect(reclaimLambdaEnis(clientOver([[]], deleted), opts)).resolves.toEqual([]);
    expect(deleted).toEqual([]);
  });

  it('waits for an attached interface, then deletes it once it is released', async () => {
    const deleted: string[] = [];
    const client = clientOver([[lambdaEni('eni-a', 'in-use')], [lambdaEni('eni-a', 'available')], []], deleted);
    await expect(reclaimLambdaEnis(client, opts)).resolves.toEqual(['eni-a']);
    expect(deleted).toEqual(['eni-a']);
  });

  it('keeps ownership when AWS reclassifies a releasing Lambda ENI as a generic interface', async () => {
    const deleted: string[] = [];
    const released: NetworkInterface = {
      ...lambdaEni('eni-a', 'available'),
      InterfaceType: 'interface',
      Description: `AWS Lambda VPC ENI-${FUNCTION}`,
    };
    const client = clientOver([[lambdaEni('eni-a', 'in-use')], [released], []], deleted);
    await expect(reclaimLambdaEnis(client, opts)).resolves.toEqual(['eni-a']);
    expect(deleted).toEqual(['eni-a']);
  });

  it('does not claim a generic interface with a non-Lambda description', async () => {
    const foreign: NetworkInterface = {
      NetworkInterfaceId: 'eni-lookalike',
      InterfaceType: 'interface',
      Status: 'available',
      Description: FUNCTION,
    };
    const deleted: string[] = [];
    await expect(reclaimLambdaEnis(clientOver([[foreign]], deleted), opts)).rejects.toThrow('eni-lookalike');
    expect(deleted).toEqual([]);
  });

  it('never deletes an interface the function does not own', async () => {
    const foreign: NetworkInterface = {
      NetworkInterfaceId: 'eni-gantry',
      InterfaceType: 'interface',
      Status: 'available',
      Description: 'gantry runner',
    };
    const deleted: string[] = [];
    await expect(reclaimLambdaEnis(clientOver([[foreign]], deleted), opts)).rejects.toThrow('eni-gantry');
    expect(deleted).toEqual([]);
  });

  it('reports the interfaces that outlast the wait', async () => {
    const client = clientOver([[lambdaEni('eni-a', 'in-use')]]);
    await expect(reclaimLambdaEnis(client, { ...opts, timeoutMs: 0 })).rejects.toThrow('eni-a');
  });

  it('treats an already-deleted interface as released', async () => {
    const err = new Error('gone');
    err.name = 'InvalidNetworkInterfaceID.NotFound';
    let call = 0;
    const client = {
      send: (command: unknown): Promise<unknown> => {
        if (command instanceof DescribeNetworkInterfacesCommand) {
          return Promise.resolve({ NetworkInterfaces: call++ === 0 ? [lambdaEni('eni-a', 'available')] : [] });
        }
        return Promise.reject(err);
      },
    } as unknown as EC2Client;
    await expect(reclaimLambdaEnis(client, opts)).resolves.toEqual([]);
  });
});
