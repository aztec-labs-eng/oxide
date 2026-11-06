import type { CurvePool, Step, curveSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type PublicClient, isAddressEqual, parseAbi } from 'viem';

import { apiCall, nowSeconds } from '../api.js';
import { assertSlippage, lessSlippage } from '../slippage.js';
import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';

export type CurveProviderConfig = {
  client: Pick<PublicClient, 'readContract'>;
  steps: ReturnType<typeof curveSteps>;
};

export type CurveRequest<From extends Address = Address, To extends Address = Address> = {
  pool: CurvePool;
  from: From;
  to: To;
  amount: bigint;
  maxSlippageBps: number;
};

export type CurveQuote<From extends Address = Address, To extends Address = Address> = Quote & {
  pool: CurvePool;
  from: From;
  to: To;
};

/** At the pool's `get_dy`. */
export function curve(c: CurveProviderConfig) {
  const provider = {
    /** `undefined` when the pool does not have both coins. */
    async quote<From extends Address, To extends Address>(
      r: CurveRequest<From, To>,
    ): Promise<CurveQuote<From, To> | undefined> {
      assertSlippage(r.maxSlippageBps);
      const i = coinIndex(r.pool, r.from);
      const j = coinIndex(r.pool, r.to);
      if (i < 0n || j < 0n || i === j) {
        return undefined;
      }
      const expectedOut = await apiCall(
        'Curve pool read',
        c.client.readContract({
          address: r.pool.address,
          abi: POOL_ABI,
          functionName: 'get_dy',
          args: [i, j, r.amount],
        }),
      );
      const { pool, from, to } = r;
      return {
        pool,
        from,
        to,
        amount: r.amount,
        expectedOut,
        minOut: lessSlippage(expectedOut, r.maxSlippageBps),
        quotedAt: nowSeconds(),
      };
    },

    step<From extends Address, To extends Address>(q: CurveQuote<From, To>, o: SwapStepOptions = {}): Step<From, To> {
      return c.steps.exchange({ pool: q.pool, from: q.from, to: q.to, minOut: o.minOut ?? q.minOut });
    },
  } satisfies SwapProvider<CurveRequest, CurveQuote>;
  return provider;
}

const POOL_ABI = parseAbi(['function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)']);

function coinIndex(pool: CurvePool, coin: Address): bigint {
  return BigInt(pool.coins.findIndex(c => isAddressEqual(c, coin)));
}
