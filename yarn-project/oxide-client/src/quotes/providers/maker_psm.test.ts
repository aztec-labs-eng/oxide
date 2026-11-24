import { DAI, LITE_PSM, USDC, USDS, USDS_PSM } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { describe, expect, it } from '@jest/globals';

import { STEPS, fakeClient, stepData } from '../test_helpers.js';
import { makerPsm } from './maker_psm.js';

const DAI_AMOUNT = 2_500n * 10n ** 18n;
// 2500 DAI at a 0.1% fee.
const USDC_OUT = 2_497_502_497n;

const psmClient = () => fakeClient({ tout: () => 10n ** 15n, to18ConversionFactor: () => 10n ** 12n });

describe('makerPsm', () => {
  it('quotes the gem of the PSM for the pair at the tout fee in its decimals', async () => {
    const client = psmClient();
    const psm = makerPsm({ psms: [LITE_PSM, USDS_PSM], client, steps: STEPS.makerPsm });

    const quote = await psm.quote({ from: DAI, to: USDC, amount: DAI_AMOUNT });

    expect(quote).toEqual({
      psm: LITE_PSM,
      expectedOut: USDC_OUT,
    });
    expect(client.reads.map(read => [read.address, read.functionName])).toEqual([
      [LITE_PSM.address, 'tout'],
      [LITE_PSM.address, 'to18ConversionFactor'],
    ]);
    await expect(psm.quote({ from: USDS, to: USDC, amount: DAI_AMOUNT })).resolves.toMatchObject({ psm: USDS_PSM });
  });

  it('sells the stable for the gem, bounded at the minOut of the caller', async () => {
    const psm = makerPsm({ psms: [LITE_PSM, USDS_PSM], client: psmClient(), steps: STEPS.makerPsm });
    const quote = (await psm.quote({ from: DAI, to: USDC, amount: DAI_AMOUNT }))!;

    expect(stepData(psm.step(quote, { minOut: USDC_OUT }))).toEqual(
      stepData(STEPS.makerPsm.buyGem({ psm: LITE_PSM, minOut: USDC_OUT })),
    );
  });

  it('does not quote a pair that no PSM sells', async () => {
    const client = psmClient();
    const psm = makerPsm({ psms: [LITE_PSM, USDS_PSM], client, steps: STEPS.makerPsm });

    await expect(psm.quote({ from: USDC, to: DAI, amount: 1n })).resolves.toBeUndefined();
    await expect(psm.quote({ from: USDC, to: USDS, amount: 1n })).resolves.toBeUndefined();
    expect(client.reads).toEqual([]);
  });
});
