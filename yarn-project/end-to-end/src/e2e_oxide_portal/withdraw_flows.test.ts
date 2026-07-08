import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// The withdrawal tests each drive a full epoch proof; on 2-core CI runners that exceeds the default budget.
const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

// A distinct L1 recipient so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// Interdependent cases sharing one portal, run in declaration order: each spends the notes the
// previous one left behind. The frozen withdraw runs last because `freeze()` is terminal.
describe('deposit -> transfer (spending a deposit) -> transfer (spending a note) -> withdraw', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const NORMAL_WITHDRAW = 500n;
  const PUBLISHED_WITHDRAW = 300n;
  const FROZEN_WITHDRAW = DEPOSIT_AMOUNT - NORMAL_WITHDRAW - PUBLISHED_WITHDRAW;

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    logger.info('Alice deposits');
    const messageSecret = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
    const { leafIndex: messageLeafIndex, messageKey } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'a transfer funded by a deposit',
    async () => {
      // Funded by the deposit, not by notes, leaving Bob the whole balance to withdraw.
      const transferResult = await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);
      expect(transferResult.tokenOperation.deposits).toHaveLength(1);
      expect(transferResult.tokenOperation.spentNotes).toHaveLength(0);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'a transfer funded by a note',
    async () => {
      // The deposit is already consumed, so a transfer spends Bob's note and claims nothing.
      // Round-tripping it back to Bob leaves his balance intact for the withdrawals below.
      const toAlice = await portal.transferOps(bob, alice, DEPOSIT_AMOUNT).submit(bob);
      expect(toAlice.tokenOperation.spentNotes).toHaveLength(1);
      expect(toAlice.tokenOperation.deposits).toHaveLength(0);

      const backToBob = await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);
      expect(backToBob.tokenOperation.spentNotes).toHaveLength(1);
      expect(backToBob.tokenOperation.deposits).toHaveLength(0);

      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      // Only ownership moved on L2; the deposit stays locked, so the portal balance is unchanged.
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob withdraws via a normal withdrawal',
    async () => {
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, NORMAL_WITHDRAW);
      // The outbox witness lookup inside `completeWithdraw` spins until the burn block is proven.
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await portal.completeWithdraw(initiation, 0 /* withdrawal_index */);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NORMAL_WITHDRAW);
    },
    TIMEOUT,
  );

  it(
    'Bob withdraws via a published withdrawal',
    async () => {
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, PUBLISHED_WITHDRAW);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      // Only the burn tx hash is passed through — `completeWithdrawPublished` rebuilds everything
      // else from on-chain state, including the withdrawal signature.
      await portal.completeWithdrawPublished(initiation.receipt.txHash, 0 /* withdrawal_index */);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(PUBLISHED_WITHDRAW);
    },
    TIMEOUT,
  );

  it(
    'Bob withdraws the remaining balance to L1 Bob and claims it after a freeze',
    async () => {
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, FROZEN_WITHDRAW);
      // The burn block MUST be proven before `freeze()` so the captured archive includes it;
      // otherwise the operation's anchor block isn't in the freeze archive.
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Freezing OxidePortal');
      await portal.freeze();
      await portal.completeFrozenWithdraw(initiation, 0 /* withdrawal_index */);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(FROZEN_WITHDRAW);
      // All three slices withdrawn: Bob's balance and the portal are drained.
      expect(await portal.getPrivateBalance(bob)).toBe(0n);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
