import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { WithdrawInitiation } from '@oxide/oxide-client/l1_operations.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// The proven-checkpoint waits each drive a full epoch proof; on 2-core CI runners that exceeds the default budget.
const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

// A distinct L1 recipient so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('frozen withdrawals after the outbox has progressed', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let bobBalanceBefore: bigint;
  let postFreezeWithdrawal: WithdrawInitiation;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const FINALIZABLE_WITHDRAW = 123n;
  const POST_FREEZE_WITHDRAW = 45n;

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    const messageSecret = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
    const { leafIndex: messageLeafIndex, messageKey } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
    // Hand the deposit to Bob so he has the balance to withdraw.
    await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);

    bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob claims a freeze-epoch withdrawal after further epochs are proven',
    async () => {
      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, FINALIZABLE_WITHDRAW);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT - FINALIZABLE_WITHDRAW);

      logger.info('Freezing OxidePortal');
      await portal.freeze();
      const freezeCheckpoint = await rollupSetup.rollup.getProvenCheckpointNumber();

      // Prove another withdrawal to progress the chain after the freeze.
      postFreezeWithdrawal = await portal.withdraw(bob, BOB_L1_RECIPIENT, POST_FREEZE_WITHDRAW);
      await rollupSetup.waitForReceiptProven(postFreezeWithdrawal.receipt);

      expect(await rollupSetup.rollup.getProvenCheckpointNumber()).toBeGreaterThan(freezeCheckpoint);

      await portal.completeFrozenWithdraw(initiation, 0 /* withdrawal_index */);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(FINALIZABLE_WITHDRAW);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT - FINALIZABLE_WITHDRAW);
      // L2 is not frozen. The second withdrawal reduced Bob's balance further.
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT - FINALIZABLE_WITHDRAW - POST_FREEZE_WITHDRAW);
    },
    TIMEOUT,
  );

  it('a withdrawal burned after the freeze cannot be finalized', async () => {
    await expect(portal.completeFrozenWithdraw(postFreezeWithdrawal, 0 /* withdrawal_index */)).rejects.toThrow();

    // All balances are unchanged.
    expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(FINALIZABLE_WITHDRAW);
    expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT - FINALIZABLE_WITHDRAW);
    expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT - FINALIZABLE_WITHDRAW - POST_FREEZE_WITHDRAW);
  });
});
