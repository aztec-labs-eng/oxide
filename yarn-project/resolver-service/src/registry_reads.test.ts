import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { undepositableReason } from './registry_reads.js';

const PORTAL = '0x00000000000000000000000000000000000000a1' as Address;
const ROLLUP = '0x00000000000000000000000000000000000000b1' as Address;
const NEW_ROLLUP = '0x00000000000000000000000000000000000000b2' as Address;
const AZTEC_REGISTRY = '0x00000000000000000000000000000000000000c1' as Address;

/** A client whose portal and Aztec Registry answer from `state`. */
function client(state: { frozen?: boolean; portalVersion?: bigint; canonical?: Address }): PublicClient {
  return {
    readContract: ({ address, functionName }: { address: Address; functionName: string }) => {
      const reads: Record<string, unknown> = {
        [`${PORTAL}:$frozen`]: state.frozen ?? false,
        [`${PORTAL}:ROLLUP_VERSION`]: state.portalVersion ?? 5n,
        [`${PORTAL}:ROLLUP`]: ROLLUP,
        [`${PORTAL}:REGISTRY`]: AZTEC_REGISTRY,
        [`${AZTEC_REGISTRY}:getCanonicalRollup`]: state.canonical ?? ROLLUP,
      };
      const key = `${address}:${functionName}`;
      return key in reads ? Promise.resolve(reads[key]) : Promise.reject(new Error(`unexpected read ${key}`));
    },
  } as unknown as PublicClient;
}

describe('undepositableReason', () => {
  it('accepts an open portal on the canonical rollup that serves the user record version', async () => {
    await expect(undepositableReason(client({}), PORTAL, 5n)).resolves.toBeUndefined();
  });

  it('refuses a frozen portal', async () => {
    await expect(undepositableReason(client({ frozen: true }), PORTAL, 5n)).resolves.toMatch(/is frozen/);
  });

  it('refuses a user record for another rollup version, such as an account that did not migrate', async () => {
    await expect(undepositableReason(client({ portalVersion: 6n }), PORTAL, 5n)).resolves.toMatch(
      /names rollup version 5, but .* serves 6/,
    );
  });

  it('refuses a portal whose rollup is no longer canonical, before anyone freezes it', async () => {
    await expect(undepositableReason(client({ canonical: NEW_ROLLUP }), PORTAL, 5n)).resolves.toMatch(
      /no longer canonical/,
    );
  });
});
