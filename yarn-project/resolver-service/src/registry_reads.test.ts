import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { undepositableReason } from './registry_reads.js';

const PORTAL = '0x00000000000000000000000000000000000000a1' as Address;
const ROLLUP = '0x00000000000000000000000000000000000000b1';

function client(reads: Record<string, unknown>): PublicClient {
  const all: Record<string, unknown> = {
    $frozen: false,
    ROLLUP_VERSION: 5n,
    ROLLUP,
    REGISTRY: '0x00000000000000000000000000000000000000c1',
    getCanonicalRollup: ROLLUP,
    ...reads,
  };
  return { readContract: ({ functionName }: { functionName: string }) => Promise.resolve(all[functionName]) } as never;
}

describe('undepositableReason', () => {
  it('accepts an open portal on the canonical rollup', async () => {
    await expect(undepositableReason(client({}), PORTAL, 5n)).resolves.toBeUndefined();
  });

  it('refuses a frozen portal and a portal whose rollup is not canonical', async () => {
    await expect(undepositableReason(client({ $frozen: true }), PORTAL, 5n)).resolves.toMatch(/frozen/);
    const newRollup = '0x00000000000000000000000000000000000000b2';
    await expect(undepositableReason(client({ getCanonicalRollup: newRollup }), PORTAL, 5n)).resolves.toMatch(
      /canonical/,
    );
  });
});
