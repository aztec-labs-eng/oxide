import type { Psm, Step, makerPsmSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type PublicClient, isAddressEqual, parseAbi } from 'viem';

import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';
import { stepMinOut } from '../utils.js';

export type MakerPsmProviderConfig = {
  psms: readonly Psm[];
  client: Pick<PublicClient, 'multicall'>;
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

export function makerPsm(config: MakerPsmProviderConfig) {
  return {
    async quote<From extends Address, To extends Address>(
      request: MakerPsmRequest<From, To>,
    ): Promise<MakerPsmQuote<From, To> | undefined> {
      const psm = config.psms.find(
        candidate => isAddressEqual(candidate.stable, request.from) && isAddressEqual(candidate.gem, request.to),
      );
      if (!psm) {
        return undefined;
      }
      const contract = { address: psm.address, abi: PSM_ABI } as const;
      const [tout, to18ConversionFactor] = await config.client.multicall({
        contracts: [
          { ...contract, functionName: 'tout' },
          { ...contract, functionName: 'to18ConversionFactor' },
        ],
        allowFailure: false,
      });
      // As `MakerPsmAdapter.psmBuyGem` computes it.
      const expectedOut = (request.amount * WAD) / (to18ConversionFactor * (WAD + tout));
      return { psm: psm as Psm<From, To>, expectedOut };
    },

    step<From extends Address, To extends Address>(
      quote: MakerPsmQuote<From, To>,
      options: SwapStepOptions,
    ): Step<From, To> {
      return config.steps.buyGem({ psm: quote.psm, minOut: stepMinOut(quote, options) });
    },
  } satisfies SwapProvider<MakerPsmRequest, MakerPsmQuote>;
}

const WAD = 10n ** 18n;

const PSM_ABI = parseAbi([
  'function tout() view returns (uint256)',
  'function to18ConversionFactor() view returns (uint256)',
]);
