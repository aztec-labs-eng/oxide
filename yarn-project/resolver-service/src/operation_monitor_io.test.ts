import { describe, expect, it } from '@jest/globals';

import { readMonitoredDeployments } from './operation_monitor_io.js';

describe('readMonitoredDeployments', () => {
  it('returns only deployments whose withdrawals ride L1 operations', async () => {
    const manifest = {
      schemaVersion: '4',
      deployments: [
        {
          portal: '0x01',
          l2Broadcaster: '0x0b',
          l2Token: '0x0c',
          rollupVersion: '7',
          chainId: '1',
          withdrawalProtocol: 'l1-operation',
          swapEscrowFactory: '0x0f',
        },
        { portal: '0x02', l2Broadcaster: '0x0d', l2Token: '0x0e', rollupVersion: '6', chainId: '1' },
      ],
    };
    const fetchFn = (() => Promise.resolve(new Response(JSON.stringify(manifest)))) as unknown as typeof fetch;

    await expect(readMonitoredDeployments('https://manifest.example/prod.v4.json', fetchFn)).resolves.toEqual([
      {
        portal: '0x01',
        l2Broadcaster: '0x0b',
        l2Token: '0x0c',
        rollupVersion: 7n,
        chainId: 1n,
        swapEscrowFactory: '0x0f',
      },
    ]);
  });

  it('rejects a manifest fetch that fails', async () => {
    const fetchFn = (() => Promise.resolve(new Response('', { status: 503 }))) as unknown as typeof fetch;

    await expect(readMonitoredDeployments('https://manifest.example/prod.v4.json', fetchFn)).rejects.toThrow(
      'HTTP 503',
    );
  });
});
