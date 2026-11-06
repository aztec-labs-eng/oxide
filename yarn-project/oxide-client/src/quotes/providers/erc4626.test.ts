import { UNBOUNDED } from '@oxide/l1-contracts/multi_step/index.js';
import { SUSDS, SUSDS_SHARE } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';

import { STEPS, fakeClient, stepData } from '../test_helpers.js';
import { erc4626 } from './erc4626.js';

const AMOUNT = 1_000n * 10n ** 18n;
const SHARES = 950n * 10n ** 18n;

describe('erc4626', () => {
  it('quotes previewDeposit, less the slippage', async () => {
    const client = fakeClient({ previewDeposit: () => SHARES });
    const vault = erc4626({ client, steps: STEPS.erc4626 });

    const quote = await vault.quote({ vault: SUSDS, amount: AMOUNT, maxSlippageBps: 10 });

    // 10 bps below the quoted shares.
    expect(quote).toEqual({
      vault: SUSDS,
      amount: AMOUNT,
      expectedOut: SHARES,
      minOut: 949_050n * 10n ** 15n,
      quotedAt: expect.any(Number),
    });
    expect(client.reads).toEqual([{ address: SUSDS_SHARE, functionName: 'previewDeposit', args: [AMOUNT] }]);
  });

  it('deposits with the bound, or with the override', async () => {
    const vault = erc4626({ client: fakeClient({ previewDeposit: () => SHARES }), steps: STEPS.erc4626 });
    const quote = await vault.quote({ vault: SUSDS, amount: AMOUNT, maxSlippageBps: 10 });

    expect(stepData(vault.step(quote))).toEqual(
      stepData(STEPS.erc4626.deposit({ vault: SUSDS, minOut: quote.minOut })),
    );
    expect(stepData(vault.step(quote, { minOut: UNBOUNDED }))).toEqual(
      stepData(STEPS.erc4626.deposit({ vault: SUSDS, minOut: UNBOUNDED })),
    );
  });

  it('rejects a slippage that is not a basis point count, before it reads', async () => {
    const client = fakeClient({});
    const vault = erc4626({ client, steps: STEPS.erc4626 });

    await expect(vault.quote({ vault: SUSDS, amount: AMOUNT, maxSlippageBps: 10_000 })).rejects.toThrow(
      /maxSlippageBps/,
    );
    expect(client.reads).toEqual([]);
  });
});
