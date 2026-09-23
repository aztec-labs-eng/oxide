import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import { type SipaEvent, findNotifiedSipaSweeps } from './sipa_events.js';

const SIPA = '0x00000000000000000000000000000000000000f4' as Address;

describe('findNotifiedSipaSweeps', () => {
  it('returns each sweep once when the recipient gets the same notification twice', async () => {
    let predictions = 0;
    const client = {
      readContract: () => {
        predictions++;
        return Promise.resolve(SIPA);
      },
      getContractEvents: () => Promise.resolve([{ args: { index: 3n, amount: 100n }, blockNumber: 9n }]),
    } as unknown as PublicClient;
    const event: SipaEvent = {
      sharedSecretSalt: Fr.random(),
      resweepable: false,
      intentHash: `0x${'11'.repeat(32)}` as Hex,
    };

    const repeat: SipaEvent = { ...event, sharedSecretSalt: new Fr(event.sharedSecretSalt.toBigInt()) };

    const sweeps = await findNotifiedSipaSweeps(client, [event, repeat], {
      sipaFactory: '0x00000000000000000000000000000000000000f1',
      implementation: '0x00000000000000000000000000000000000000f2',
      owner: '0x00000000000000000000000000000000000000f3',
      rollupVersion: 7n,
    });

    expect(predictions).toBe(1);
    expect(sweeps).toEqual([{ event, sipa: SIPA, index: 3n, amount: 100n }]);
  });
});
