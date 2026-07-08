import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// The collision test drives a full epoch proof and two L1 finalizations; on 2-core CI runners that
// exceeds the default budget.
const TIMEOUT = 1_200_000;

// A distinct L1 recipient so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('multi-withdrawal withdraw with (recipient, amount) collision', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let bob: AztecAddress;

  jest.setTimeout(TIMEOUT);

  // Two withdraws to the same L1 recipient for the same amount in one tx. Without the
  // contract-derived per-withdrawal randomness folded into the withdraw content hash, both would
  // produce identical outbox leaves and only one could ever be finalized on L1.
  const WITHDRAW_AMOUNT = 200n;
  const DEPOSIT_AMOUNT_MULTI = WITHDRAW_AMOUNT * 2n;

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT_MULTI });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob withdraws to L1 Bob twice in one tx with identical (recipient, amount), both finalize on L1',
    async () => {
      // Deposit to give Bob enough balance for two equal withdraws.
      const messageSecret = Fr.random();
      const { event } = await portal.deposit(bob, DEPOSIT_AMOUNT_MULTI, messageSecret);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.storeUnclaimedDeposit(bob, DEPOSIT_AMOUNT_MULTI, messageSecret, messageLeafIndex);

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      // Two withdrawals, identical (recipient, amount). The contract's `next_randomness` makes the
      // resulting L2->L1 message hashes distinct, so each can land its own outbox leaf and be
      // finalized independently.
      const initiation = await portal
        .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
        .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
        .submit(bob);

      expect(initiation.tokenOperation.deposits).toHaveLength(1);
      expect(initiation.tokenOperation.withdrawals.length).toBe(2);
      expect(
        initiation.tokenOperation.withdrawals[0].randomness.equals(initiation.tokenOperation.withdrawals[1].randomness),
      ).toBe(false);

      await rollupSetup.waitForReceiptProven(initiation.receipt);

      await portal.completeWithdraw(initiation, 0 /* withdrawal_index */);
      await portal.completeWithdraw(initiation, 1 /* withdrawal_index */);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT_MULTI);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
