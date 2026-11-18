import type { CurvePool, Step, curveSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type PublicClient, isAddressEqual, parseAbi } from 'viem';

import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';
import { stepMinOut } from '../utils.js';

export type CurveProviderConfig = {
  client: Pick<PublicClient, 'readContract'>;
  steps: ReturnType<typeof curveSteps>;
};

export type CurveRequest<From extends Address = Address, To extends Address = Address> = {
  pool: CurvePool;
  from: From;
  to: To;
  amount: bigint;
};

export type CurveQuote<From extends Address = Address, To extends Address = Address> = Quote & {
  pool: CurvePool;
  from: From;
  to: To;
};

export function curve(config: CurveProviderConfig) {
  return {
    async quote<From extends Address, To extends Address>(
      request: CurveRequest<From, To>,
    ): Promise<CurveQuote<From, To> | undefined> {
      const i = coinIndex(request.pool, request.from);
      const j = coinIndex(request.pool, request.to);
      if (i < 0n || j < 0n || i === j) {
        return undefined;
      }
      const expectedOut = await config.client.readContract({
        address: request.pool.address,
        abi: POOL_ABI,
        functionName: 'get_dy',
        args: [i, j, request.amount],
      });
      const { pool, from, to } = request;
      return {
        pool,
        from,
        to,
        expectedOut,
      };
    },

    step<From extends Address, To extends Address>(
      quote: CurveQuote<From, To>,
      options: SwapStepOptions,
    ): Step<From, To> {
      return config.steps.exchange({
        pool: quote.pool,
        from: quote.from,
        to: quote.to,
        minOut: stepMinOut(quote, options),
      });
    },
  } satisfies SwapProvider<CurveRequest, CurveQuote>;
}

const POOL_ABI = parseAbi(['function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)']);

function coinIndex(pool: CurvePool, coin: Address): bigint {
  return BigInt(pool.coins.findIndex(poolCoin => isAddressEqual(poolCoin, coin)));
}
