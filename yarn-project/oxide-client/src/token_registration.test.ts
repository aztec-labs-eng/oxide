import { EthAddress } from '@aztec-labs/aztec.js/addresses';

import type { OxidePortalContract } from '@oxide/l1-contracts';

import { describe, expect, it } from '@jest/globals';

import { readOxideTokenImmutables } from './token_registration.js';

describe('readOxideTokenImmutables', () => {
  it('reads the portal handles and the underlying metadata', async () => {
    const portalAddress = EthAddress.random();
    const teeRegistry = EthAddress.random();
    const underlying = EthAddress.random();
    const metadata: Record<string, unknown> = { name: 'Dai Stablecoin', symbol: 'DAI', decimals: 18 };
    const portal = {
      address: portalAddress,
      getTeeRegistry: () => Promise.resolve(teeRegistry),
      getUnderlying: () => Promise.resolve(underlying),
      getTxAmountCap: () => Promise.resolve(2583n * 10n ** 18n),
      client: {
        readContract: ({ address, functionName }: { address: string; functionName: string }) => {
          if (address !== underlying.toString()) {
            throw new Error(`unexpected read of ${address}`);
          }
          return Promise.resolve(metadata[functionName]);
        },
      },
    } as unknown as OxidePortalContract;

    await expect(readOxideTokenImmutables(portal)).resolves.toEqual({
      portal: portalAddress,
      teeRegistry,
      name: 'Dai Stablecoin',
      symbol: 'DAI',
      decimals: 18,
      maxNoteAmount: 2583n * 10n ** 18n,
    });
  });
});
