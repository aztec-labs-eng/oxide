import { Fr } from '@aztec/aztec.js/fields';

import { buildRefundFrozenDepositPortalCalldata } from '@oxide/oxide-client/atlatl/index.js';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { FEED_ANSWER, FEED_DECIMALS } from '../test_utils/l1/price_feed_stub.js';
import type { Portal } from '../test_utils/portal/portal.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';
import { type RefundRelayer, createRefundPortal, startRefundRelayer } from './fixtures.js';

const TIMEOUT = 300_000;
const BOB_DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
// This tip alone covers the gas cost of the refund.
const SUFFICIENT_TIP = 15n * 10n ** 18n;
// This tip cannot fund execution without the subsidy.
const INSUFFICIENT_TIP = 5n * 10n ** 18n;
const tokenCost = (wei: bigint) => (wei * FEED_ANSWER) / 10n ** BigInt(FEED_DECIMALS);

const ALICE_DEPOSIT_AMOUNT = 100n;

describe('relayed refunds of frozen deposits', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let refund: RefundRelayer;
  let broadcastRefund: (refundTip: bigint) => ReturnType<RefundRelayer['broadcast']>;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
  });

  afterAll(async () => {
    await rollupSetup?.teardown();
  });

  beforeEach(async () => {
    const { accounts, aztecNode } = rollupSetup.context;
    const [alice, bob] = accounts;
    portal = await createRefundPortal(rollupSetup, BOB_DEPOSIT_AMOUNT + ALICE_DEPOSIT_AMOUNT);
    const aliceSecret = Fr.random();
    const bobSecret = Fr.random();
    const aliceDeposit = await portal.deposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret);
    const bobDeposit = await portal.deposit(bob, BOB_DEPOSIT_AMOUNT, bobSecret);
    await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey, bobDeposit.event!.messageKey);
    // Alice's proven transfer puts Bob's unspent deposit in the proven message tree before the freeze.
    await portal.storeDeposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret, aliceDeposit.event!.leafIndex);
    const receipt = await portal.transfer(alice, bob, ALICE_DEPOSIT_AMOUNT);
    await rollupSetup.waitForReceiptProven(receipt);
    await portal.freeze();

    const refundRecipient = await rollupSetup.refundRecipient(bob);
    refund = await startRefundRelayer(rollupSetup, portal);
    broadcastRefund = async refundTip => {
      const calldata = await buildRefundFrozenDepositPortalCalldata(
        { portal: portal.portal, chain: aztecNode, signer: portal.signer, l2Token: portal.contract.address },
        {
          executorCall: refund.executorCall(refundTip),
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobSecret,
          ...refundRecipient,
          messageKey: bobDeposit.event!.messageKey,
          messageLeafIndex: bobDeposit.event!.leafIndex,
        },
      );
      return refund.broadcast(calldata);
    };
  });

  afterEach(async () => {
    await refund?.stop();
  });

  it('executes with the tip alone', async () => {
    const { operationId, ethBefore } = await broadcastRefund(SUFFICIENT_TIP);
    await refund.waitForExecution(operationId);

    const ethSpent = ethBefore - (await refund.ethBalance());
    expect(ethSpent).toBeGreaterThan(0n);
    expect(SUFFICIENT_TIP).toBeGreaterThan(tokenCost(ethSpent));
    expect(await refund.payout()).toBe(SUFFICIENT_TIP);
    expect(await refund.subsidyBalance()).toBe(0n);
    expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(BOB_DEPOSIT_AMOUNT - SUFFICIENT_TIP);
    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
  });

  it('executes with a subsidy when the tip does not cover gas', async () => {
    await refund.fundSubsidy(SUBSIDY_BUDGET);
    const { operationId, ethBefore } = await broadcastRefund(INSUFFICIENT_TIP);
    await refund.waitForExecution(operationId);

    const ethSpent = ethBefore - (await refund.ethBalance());
    const payout = await refund.payout();
    expect(INSUFFICIENT_TIP).toBeLessThan(tokenCost(ethSpent));
    expect(payout).toBeGreaterThan(tokenCost(ethSpent));
    expect(await refund.subsidyBalance()).toBe(SUBSIDY_BUDGET - (payout - INSUFFICIENT_TIP));
    expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(BOB_DEPOSIT_AMOUNT - INSUFFICIENT_TIP);
    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
  });

  it('defers without spending gas when the tip is insufficient and no subsidy is available', async () => {
    const { operationId, ethBefore } = await broadcastRefund(INSUFFICIENT_TIP);
    expect(await refund.waitForDeferral(operationId)).toMatchObject({
      status: 'pending',
      lastReason: 'unprofitable',
      attempts: 0,
    });

    expect(await refund.ethBalance()).toBe(ethBefore);
    expect(await refund.payout()).toBe(0n);
    expect(await refund.subsidyBalance()).toBe(0n);
    expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(0n);
    expect(await portal.getPortalBalance()).toBe(BOB_DEPOSIT_AMOUNT + ALICE_DEPOSIT_AMOUNT);
  });
});
