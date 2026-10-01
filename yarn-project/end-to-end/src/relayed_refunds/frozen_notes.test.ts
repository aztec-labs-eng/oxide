import { Fr } from '@aztec/aztec.js/fields';

import { buildRefundFrozenNotesPortalCalldata } from '@oxide/oxide-client/atlatl/index.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { FEED_ANSWER, FEED_DECIMALS } from '../test_utils/l1/price_feed_stub.js';
import type { Portal } from '../test_utils/portal/portal.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';
import { type RefundRelayer, createRefundPortal, startRefundRelayer } from './fixtures.js';

const TIMEOUT = 300_000;
const REFUND_AMOUNT = 1_000n * 10n ** 18n;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
// This tip alone covers the gas cost of the refund.
const SUFFICIENT_TIP = 15n * 10n ** 18n;
// This tip covers the overhead and fee reserve, but cannot fund execution without the subsidy.
const INSUFFICIENT_TIP = 5n * 10n ** 18n;
const tokenCost = (wei: bigint) => (wei * FEED_ANSWER) / 10n ** BigInt(FEED_DECIMALS);

describe('relayed refunds of frozen notes', () => {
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
    portal = await createRefundPortal(rollupSetup, REFUND_AMOUNT);
    const secret = Fr.random();
    const deposit = await portal.deposit(alice, REFUND_AMOUNT, secret);
    await rollupSetup.makeInboxMessageConsumable(deposit.event!.messageKey);
    await portal.storeDeposit(alice, REFUND_AMOUNT, secret, deposit.event!.leafIndex);
    const receipt = await portal.transfer(alice, bob, REFUND_AMOUNT);
    await rollupSetup.waitForReceiptProven(receipt);
    await portal.freeze();

    const notesToRefund = await getRefundableFrozenNotes(
      portal.portal,
      portal.contract,
      aztecNode,
      bob,
      portal.resolveSpendMetadata,
    );
    expect(notesToRefund).toHaveLength(1);
    refund = await startRefundRelayer(rollupSetup, portal);
    broadcastRefund = async refundTip => {
      const calldata = await buildRefundFrozenNotesPortalCalldata(
        { portal: portal.portal, chain: aztecNode, signer: portal.signer, l2Token: portal.contract.address },
        {
          executorCall: refund.executorCall(refundTip),
          notesToRefund,
          owner: rollupSetup.passkeyAccount(bob),
          resolveSpendMetadata: portal.resolveSpendMetadata,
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
    expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(REFUND_AMOUNT - SUFFICIENT_TIP);
    expect(await portal.getPortalBalance()).toBe(0n);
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
    expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(REFUND_AMOUNT - INSUFFICIENT_TIP);
    expect(await portal.getPortalBalance()).toBe(0n);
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
    expect(await portal.getPortalBalance()).toBe(REFUND_AMOUNT);
  });
});
