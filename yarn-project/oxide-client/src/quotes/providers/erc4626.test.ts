import { SUSDS, SUSDS_SHARE } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';

import { STEPS, fakeClient, stepData } from '../test_helpers.js';
import { erc4626 } from './erc4626.js';

const AMOUNT = 1_000n * 10n ** 18n;
const SHARES = 950n * 10n ** 18n;
const MIN_SHARES = 949n * 10n ** 18n;

describe('erc4626', () => {
  it('quotes previewDeposit', async () => {
    const client = fakeClient({ previewDeposit: () => SHARES });
    const vault = erc4626({ client, steps: STEPS.erc4626 });

    const quote = await vault.quote({ vault: SUSDS, amount: AMOUNT });

    expect(quote).toEqual({
      vault: SUSDS,
      expectedOut: SHARES,
    });
    expect(client.reads).toEqual([{ address: SUSDS_SHARE, functionName: 'previewDeposit', args: [AMOUNT] }]);
  });

  it('deposits bounded at the minOut of the caller', async () => {
    const vault = erc4626({ client: fakeClient({ previewDeposit: () => SHARES }), steps: STEPS.erc4626 });
    const quote = await vault.quote({ vault: SUSDS, amount: AMOUNT });

    expect(stepData(vault.step(quote, { minOut: MIN_SHARES }))).toEqual(
      stepData(STEPS.erc4626.deposit({ vault: SUSDS, minOut: MIN_SHARES })),
    );
  });
});
