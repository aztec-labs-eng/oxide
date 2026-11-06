import type { Psm, Step, makerPsmSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type PublicClient, isAddressEqual, parseAbi } from 'viem';

import { apiCall, nowSeconds } from '../api.js';
import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';

export type MakerPsmProviderConfig = {
  /** For example the USDC LitePSM and its USDS wrapper. */
  psms: readonly Psm[];
  client: Pick<PublicClient, 'readContract'>;
  steps: ReturnType<typeof makerPsmSteps>;
};

export type MakerPsmRequest<From extends Address = Address, To extends Address = Address> = {
  from: From;
  to: To;
  amount: bigint;
};

export type MakerPsmQuote<From extends Address = Address, To extends Address = Address> = Quote & {
  psm: Psm<From, To>;
};

/** At the PSM's `tout`. The price is fixed, so `minOut` is `expectedOut`. */
export function makerPsm(c: MakerPsmProviderConfig) {
  const provider = {
    /** `undefined` when no PSM of the config sells `from` for `to`. */
    async quote<From extends Address, To extends Address>(
      r: MakerPsmRequest<From, To>,
    ): Promise<MakerPsmQuote<From, To> | undefined> {
      const psm = c.psms.find(p => isAddressEqual(p.stable, r.from) && isAddressEqual(p.gem, r.to));
      if (!psm) {
        return undefined;
      }
      const contract = { address: psm.address, abi: PSM_ABI } as const;
      const [tout, to18ConversionFactor] = await apiCall(
        'Maker PSM read',
        Promise.all([
          c.client.readContract({ ...contract, functionName: 'tout' }),
          c.client.readContract({ ...contract, functionName: 'to18ConversionFactor' }),
        ]),
      );
      // As `MakerPsmAdapter.psmBuyGem` computes it.
      const expectedOut = (r.amount * WAD) / (to18ConversionFactor * (WAD + tout));
      return { psm: psm as Psm<From, To>, amount: r.amount, expectedOut, minOut: expectedOut, quotedAt: nowSeconds() };
    },

    step<From extends Address, To extends Address>(
      q: MakerPsmQuote<From, To>,
      o: SwapStepOptions = {},
    ): Step<From, To> {
      return c.steps.buyGem({ psm: q.psm, minOut: o.minOut ?? q.minOut });
    },
  } satisfies SwapProvider<MakerPsmRequest, MakerPsmQuote>;
  return provider;
}

const WAD = 10n ** 18n;

const PSM_ABI = parseAbi([
  'function tout() view returns (uint256)',
  'function to18ConversionFactor() view returns (uint256)',
]);
