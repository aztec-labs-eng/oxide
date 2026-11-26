import { DAI, THREE_POOL, USDT, WETH } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';

import { STEPS, fakeClient, stepData } from '../test_helpers.js';
import { curve } from './curve.js';

const DAI_AMOUNT = 2_500n * 10n ** 18n;
const USDT_OUT = 2_495_000_000n;
const MIN_OUT = 2_487_515_000n;
const request = { pool: THREE_POOL, from: DAI, to: USDT, amount: DAI_AMOUNT };

describe('curve', () => {
  it('quotes get_dy of the coin indices', async () => {
    // eslint-disable-next-line camelcase
    const client = fakeClient({ get_dy: () => USDT_OUT });
    const pool = curve({ client, steps: STEPS.curve });

    const quote = await pool.quote(request);

    expect(quote).toEqual({
      pool: THREE_POOL,
      from: DAI,
      to: USDT,
      expectedOut: USDT_OUT,
    });
    expect(client.reads).toEqual([{ address: THREE_POOL.address, functionName: 'get_dy', args: [0n, 2n, DAI_AMOUNT] }]);
  });

  it('exchanges bounded at the minOut of the caller', async () => {
    // eslint-disable-next-line camelcase
    const pool = curve({ client: fakeClient({ get_dy: () => USDT_OUT }), steps: STEPS.curve });
    const quote = (await pool.quote(request))!;

    expect(stepData(pool.step(quote, { minOut: MIN_OUT }))).toEqual(
      stepData(STEPS.curve.exchange({ pool: THREE_POOL, from: DAI, to: USDT, minOut: MIN_OUT })),
    );
  });

  it('does not quote a coin that the pool does not have, or the same coin twice', async () => {
    const client = fakeClient({});
    const pool = curve({ client, steps: STEPS.curve });

    await expect(pool.quote({ ...request, to: WETH })).resolves.toBeUndefined();
    await expect(pool.quote({ ...request, to: DAI })).resolves.toBeUndefined();
    expect(client.reads).toEqual([]);
  });
});
