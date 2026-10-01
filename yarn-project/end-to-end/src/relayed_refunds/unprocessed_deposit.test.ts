import { Fr } from '@aztec/aztec.js/fields';
import { InboxContract } from '@aztec/ethereum/contracts';

import { OxidePortalAbi, UnprocessedDepositRefundVerifierAbi } from '@oxide/l1-contracts';
import { buildRefundUnprocessedDepositPortalCalldata } from '@oxide/oxide-client/atlatl/index.js';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, decodeFunctionData, hexToBigInt, toHex } from 'viem';

import { FEED_ANSWER, FEED_DECIMALS } from '../test_utils/l1/price_feed_stub.js';
import { type Portal, plainExecutorCall } from '../test_utils/portal/portal.js';
import { buildInboxSiblingPath } from '../test_utils/rollup/inbox.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';
import { type RefundRelayer, createRefundPortal, startRefundRelayer } from './fixtures.js';

const TIMEOUT = 300_000;
const BOB_DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
// This tip alone covers the gas cost of the refund.
const SUFFICIENT_TIP = 15n * 10n ** 18n;
// This tip covers the overhead and fee reserve, but cannot fund execution without the subsidy.
const INSUFFICIENT_TIP = 5n * 10n ** 18n;
const tokenCost = (wei: bigint) => (wei * FEED_ANSWER) / 10n ** BigInt(FEED_DECIMALS);

const ALICE_DEPOSIT_AMOUNT = 100n;
// The verifier's errors decode the refusal of a proof that the portal passes on to it.
const REPLAY_ABI = [...OxidePortalAbi, ...UnprocessedDepositRefundVerifierAbi];

/** The nullifier plus the BN254 modulus: a different bytes32, but the same field element. */
function aliasedByTheModulus(nullifier: Hex): Hex {
  return toHex(hexToBigInt(nullifier) + Fr.MODULUS, { size: 32 });
}

describe('relayed refunds of unprocessed deposits', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let refund: RefundRelayer;
  let refundCalldata: (refundTip: bigint) => Promise<Hex>;
  let broadcastRefund: (refundTip: bigint) => ReturnType<RefundRelayer['broadcast']>;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
  });

  afterAll(async () => {
    await rollupSetup?.teardown();
  });

  beforeEach(async () => {
    const { accounts, aztecNode, deployL1ContractsValues } = rollupSetup.context;
    const { l1Client, l1ContractAddresses } = deployL1ContractsValues;
    const [alice, bob] = accounts;
    portal = await createRefundPortal(rollupSetup, BOB_DEPOSIT_AMOUNT + ALICE_DEPOSIT_AMOUNT);
    const aliceSecret = Fr.random();
    const aliceDeposit = await portal.deposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret);
    await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey);
    await portal.storeDeposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret, aliceDeposit.event!.leafIndex);
    const receipt = await portal.transfer(alice, bob, ALICE_DEPOSIT_AMOUNT);
    await rollupSetup.waitForReceiptProven(receipt);

    const bobSecret = Fr.random();
    const bobDeposit = await portal.deposit(bob, BOB_DEPOSIT_AMOUNT, bobSecret);
    // The inbox must absorb Bob's deposit after the last proven checkpoint.
    const depositCheckpoint = bobDeposit.event!.leafIndex / 1024n + 1n;
    while ((await portal.getInboxInProgress()) <= depositCheckpoint) {
      await rollupSetup.advanceL2Block();
    }
    await portal.freeze();

    const refundRecipient = await rollupSetup.refundRecipient(bob);
    const inboxSiblingPath = await buildInboxSiblingPath(
      new InboxContract(l1Client, l1ContractAddresses.inboxAddress),
      bobDeposit.event!.leafIndex,
    );
    refund = await startRefundRelayer(rollupSetup, portal);
    refundCalldata = refundTip =>
      buildRefundUnprocessedDepositPortalCalldata(
        { portal: portal.portal, chain: aztecNode, signer: portal.signer, l2Token: portal.contract.address },
        {
          executorCall: refund.executorCall(refundTip),
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobSecret,
          ...refundRecipient,
          messageLeafIndex: bobDeposit.event!.leafIndex,
          inboxSiblingPath,
        },
      );
    broadcastRefund = async refundTip => refund.broadcast(await refundCalldata(refundTip));
  });

  afterEach(async () => {
    await refund?.stop();
  });

  it('executes with the tip alone and refuses a replay under the nullifier plus the field modulus', async () => {
    const calldata = await refundCalldata(SUFFICIENT_TIP);
    const { operationId, ethBefore } = await refund.broadcast(calldata);
    await refund.waitForExecution(operationId);

    const ethSpent = ethBefore - (await refund.ethBalance());
    expect(ethSpent).toBeGreaterThan(0n);
    expect(SUFFICIENT_TIP).toBeGreaterThan(tokenCost(ethSpent));
    expect(await refund.payout()).toBe(SUFFICIENT_TIP);
    expect(await refund.subsidyBalance()).toBe(0n);
    expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(BOB_DEPOSIT_AMOUNT - SUFFICIENT_TIP);
    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);

    // The nullifier plus the BN254 modulus is a different bytes32, but the same field element. The circuit cannot tell
    // the two apart, and the portal keys a spent refund nullifier by its raw bytes32, so the alias gets past the spent
    // set. The verifier contract refuses a public input at or above the modulus, so the portal accepts only the
    // canonical nullifier. The unprocessed flow runs the verifier before the enclave signature, so the verifier refuses
    // it first.
    const executed = decodeFunctionData({ abi: OxidePortalAbi, data: calldata });
    if (executed.functionName !== 'refundUnprocessedDeposit') {
      throw new Error(`${executed.functionName} is not an unprocessed deposit refund`);
    }
    const [args] = executed.args;
    await expect(
      rollupSetup.context.deployL1ContractsValues.l1Client.simulateContract({
        address: portal.portal.address.toString() as Address,
        abi: REPLAY_ABI,
        functionName: 'refundUnprocessedDeposit',
        args: [{ ...args, siloedNullifier: aliasedByTheModulus(args.siloedNullifier) }],
      }),
    ).rejects.toThrow(/ValueGeFieldOrder/);
  });

  it('executes with a subsidy when the tip does not cover gas', async () => {
    // The executor hands the tip recipient to WithdrawalSubsidy.paySubsidy, which refuses the zero address. There is
    // no sensible payee to guess, so the helper refuses the call instead of the chain refusing it.
    expect(() =>
      plainExecutorCall(portal, refund.recipient, { withdrawalSubsidy: portal.withdrawalSubsidyAddress }),
    ).toThrow(/non-zero tip recipient/);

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
