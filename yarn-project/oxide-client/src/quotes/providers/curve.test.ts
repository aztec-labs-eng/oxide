import { UNBOUNDED } from '@oxide/l1-contracts/multi_step/index.js';
import { DAI, THREE_POOL, USDT, WETH } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';

import { STEPS, fakeClient, stepData } from '../test_helpers.js';
import { curve } from './curve.js';

const DAI_AMOUNT = 2_500n * 10n ** 18n;
const USDT_OUT = 2_495_000_000n;
const request = { pool: THREE_POOL, from: DAI, to: USDT, amount: DAI_AMOUNT, maxSlippageBps: 30 };

describe('curve', () => {
  it('quotes get_dy of the coin indices, less the slippage', async () => {
    // eslint-disable-next-line camelcase
    const client = fakeClient({ get_dy: () => USDT_OUT });
    const pool = curve({ client, steps: STEPS.curve });

    const quote = await pool.quote(request);

    // 30 bps below the quoted output.
    const minOut = 2_487_515_000n;
    expect(quote).toEqual({
      pool: THREE_POOL,
      from: DAI,
      to: USDT,
      amount: DAI_AMOUNT,
      expectedOut: USDT_OUT,
      minOut,
      quotedAt: expect.any(Number),
    });
    expect(client.reads).toEqual([{ address: THREE_POOL.address, functionName: 'get_dy', args: [0n, 2n, DAI_AMOUNT] }]);
  });

  it('exchanges with the bound, or with the override', async () => {
    // eslint-disable-next-line camelcase
    const pool = curve({ client: fakeClient({ get_dy: () => USDT_OUT }), steps: STEPS.curve });
    const quote = (await pool.quote(request))!;

    const exchange = (minOut: bigint) =>
      stepData(STEPS.curve.exchange({ pool: THREE_POOL, from: DAI, to: USDT, minOut }));
    expect(stepData(pool.step(quote))).toEqual(exchange(quote.minOut));
    expect(stepData(pool.step(quote, { minOut: UNBOUNDED }))).toEqual(exchange(UNBOUNDED));
  });

  it('rejects a failed read as api', async () => {
    // eslint-disable-next-line camelcase
    const client = fakeClient({ get_dy: () => Promise.reject(new Error('rpc down')) });
    const pool = curve({ client, steps: STEPS.curve });
    await expect(pool.quote(request)).rejects.toMatchObject({
      reason: 'api',
      message: 'Curve pool read failed: rpc down',
    });
  });

  it('does not quote a coin that the pool does not have, or the same coin twice', async () => {
    const client = fakeClient({});
    const pool = curve({ client, steps: STEPS.curve });

    await expect(pool.quote({ ...request, to: WETH })).resolves.toBeUndefined();
    await expect(pool.quote({ ...request, to: DAI })).resolves.toBeUndefined();
    expect(client.reads).toEqual([]);
  });
});
