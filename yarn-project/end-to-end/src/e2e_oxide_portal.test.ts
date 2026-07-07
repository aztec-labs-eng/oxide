import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { WithdrawInitiation } from '@oxide/oxide-client/l1_operations.js';
import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { jest } from '@jest/globals';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

// The multi-withdrawal test drives two full epoch proofs; on 2-core CI runners that exceeds the
// default budget.
const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

// Distinct L1 recipients so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_oxide_portal', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  describe('deposit -> transfer (spending a deposit) -> transfer (spending a note) -> withdraw', () => {
    // Interdependent cases sharing one portal, run in declaration order: each spends the notes the
    // previous one left behind. The frozen withdraw runs last because `freeze()` is terminal.
    let portal: Portal;

    const NORMAL_WITHDRAW = 500n;
    const PUBLISHED_WITHDRAW = 300n;
    const FROZEN_WITHDRAW = DEPOSIT_AMOUNT - NORMAL_WITHDRAW - PUBLISHED_WITHDRAW;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Alice deposits');
      const messageSecret = Fr.random();
      const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
    }, TIMEOUT);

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

  describe('frozen withdrawals after the outbox has progressed', () => {
    let portal: Portal;
    let bobBalanceBefore: bigint;
    let postFreezeWithdrawal: WithdrawInitiation;

    const FINALIZABLE_WITHDRAW = 123n;
    const POST_FREEZE_WITHDRAW = 45n;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      const messageSecret = Fr.random();
      const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
      // Hand the deposit to Bob so he has the balance to withdraw.
      await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);

      bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
    }, TIMEOUT);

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

  describe('Lazy claiming behavior', () => {
    let portal: Portal;

    const FIRST_DEPOSIT = 300n;
    const SECOND_DEPOSIT = 200n;
    const FIRST_TRANSFER = 120n;

    // Captured by the first test so the store-after-consume test can replay the exact same deposit.
    let firstDepositMessageSecret: Fr;
    let firstDepositLeafIndex: bigint;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: FIRST_DEPOSIT + SECOND_DEPOSIT });
    });

    it('stores an unclaimed deposit', async () => {
      const messageSecret = Fr.random();
      const { event } = await portal.deposit(alice, FIRST_DEPOSIT, messageSecret);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      await portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, messageSecret, event!.leafIndex);

      firstDepositMessageSecret = messageSecret;
      firstDepositLeafIndex = event!.leafIndex;

      expect(await portal.getPrivateBalance(alice)).toBe(FIRST_DEPOSIT);
    });

    it('rejects storing the same deposit twice', async () => {
      await expect(
        portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, firstDepositMessageSecret, firstDepositLeafIndex),
      ).rejects.toThrow(/deposit already stored/);
    });

    it('a spend claims the stored deposit', async () => {
      const result = await portal.transferOps(alice, bob, FIRST_TRANSFER).submit(alice);

      expect(result.tokenOperation.deposits).toHaveLength(1);
      // The consumed deposit no longer counts toward the balance: what remains is the change note.
      expect(await portal.getPrivateBalance(alice)).toBe(FIRST_DEPOSIT - FIRST_TRANSFER);
      expect(await portal.getPrivateBalance(bob)).toBe(FIRST_TRANSFER);
    });

    it('rejects storing an already-consumed deposit', async () => {
      // The message is still in the L1 -> L2 message tree (consumption only emits its nullifier),
      // so this fails on the nullifier check rather than on membership.
      await expect(
        portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, firstDepositMessageSecret, firstDepositLeafIndex),
      ).rejects.toThrow(/deposit already claimed/);
    });
  });

  describe('Multiple operations in a single tx', () => {
    describe('without squashing', () => {
      let portal: Portal;

      beforeAll(async () => {
        portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      });

      it('Alice claims 2 deposits across 2 transfers in one tx', async () => {
        const DEPOSIT_AMOUNT_0 = 123n;
        const DEPOSIT_AMOUNT_1 = 45n;

        const secret0 = Fr.random();
        const deposit0 = await portal.deposit(alice, DEPOSIT_AMOUNT_0, secret0);
        await rollupSetup.makeInboxMessageConsumable(deposit0.event!.messageKey);

        const secret1 = Fr.random();
        const deposit1 = await portal.deposit(alice, DEPOSIT_AMOUNT_1, secret1);
        await rollupSetup.makeInboxMessageConsumable(deposit1.event!.messageKey);

        await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT_0, secret0, deposit0.event!.leafIndex);
        await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT_1, secret1, deposit1.event!.leafIndex);

        expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1);

        // Each transfer spends exactly one deposit and produces one note for bob - nothing is squashed.
        const result = await portal
          .transferOps(alice, bob, DEPOSIT_AMOUNT_0)
          .transferOps(alice, bob, DEPOSIT_AMOUNT_1)
          .submit(alice);

        expect(result.tokenOperation.deposits).toHaveLength(2);
        expect(result.tokenOperation.spentNotes).toHaveLength(0);
        // One note per transfer to Bob; neither operation leaves a change note.
        expect(result.tokenOperation.createdNotes).toHaveLength(2);

        expect(await portal.getPrivateBalance(alice)).toBe(0n);
        expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1);
      });
    });

    describe('with squashing', () => {
      let portal: Portal;

      const ALICE_DEPOSIT_AMOUNT = 400n;
      const TRANSFER_AMOUNT = 150n;
      const SECOND_TRANSFER_AMOUNT = 100n;

      beforeAll(async () => {
        portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      });

      it(
        'L1 Alice deposits, then transfers twice to Bob in one tx — a transient pair is squashed',
        async () => {
          const messageSecret = Fr.random();
          const { event } = await portal.deposit(alice, ALICE_DEPOSIT_AMOUNT, messageSecret);
          const { leafIndex: messageLeafIndex, messageKey } = event!;
          await rollupSetup.makeInboxMessageConsumable(messageKey);
          await portal.storeUnclaimedDeposit(alice, ALICE_DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);

          // The first transfer claims the deposit and creates Alice's change note; the second
          // transfer spends that change note in the same tx and phase. `collectTokenEffects`
          // squashes the create+nullify pair, so the TEE signs only the surviving notes. A
          // zero-filled signature capsule is supplied for the squashed-out (transient) insertion
          // so strict-mode `load_signature` still finds something — the note never lands in
          // anyone's PXE so `validate_note` never runs.
          const result = await portal
            .transferOps(alice, bob, TRANSFER_AMOUNT)
            .transferOps(alice, bob, SECOND_TRANSFER_AMOUNT)
            .submit(alice);

          // Surviving effects: the deposit claim, Bob's two notes, and Alice's final change note.
          expect(result.tokenOperation.deposits).toHaveLength(1);
          expect(result.tokenOperation.spentNotes).toHaveLength(0);
          expect(result.tokenOperation.createdNotes).toHaveLength(3);

          expect(await portal.getPrivateBalance(alice)).toBe(
            ALICE_DEPOSIT_AMOUNT - TRANSFER_AMOUNT - SECOND_TRANSFER_AMOUNT,
          );
          expect(await portal.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT + SECOND_TRANSFER_AMOUNT);
          expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
        },
        TIMEOUT,
      );

      it('follow-up: Alice can spend the change note', async () => {
        await portal.transfer(alice, bob, ALICE_DEPOSIT_AMOUNT - TRANSFER_AMOUNT - SECOND_TRANSFER_AMOUNT);

        expect(await portal.getPrivateBalance(alice)).toBe(0n);
        expect(await portal.getPrivateBalance(bob)).toBe(ALICE_DEPOSIT_AMOUNT);
      });
    });

    describe('per-tx cap', () => {
      // Over-cap rejection lives in the Noir TXE tests (src/test.nr). The at-cap success path needs a
      // funded balance, which TXE can't seed (its L1->L2 tree only holds zero leaves), so it lives here
      // via deposits. Deposits are themselves capped, so the over-cap balance is built from two sub-cap
      // deposits that the cap-sized transfer below must merge.
      //
      // TODO(F-763): Move this test to Noir once TXE supports deposits.
      // https://linear.app/aztec-labs/issue/F-763.
      let portal: Portal;

      // Two sub-cap deposits summing to just over the cap. Neither covers a cap-sized spend alone.
      const FIRST_DEPOSIT = TX_AMOUNT_CAP - 1n;
      const SECOND_DEPOSIT = 2n;
      const OVER_CAP = FIRST_DEPOSIT + SECOND_DEPOSIT;

      beforeAll(async () => {
        portal = await factory.deployPortal({ mintAmount: OVER_CAP });
        for (const amount of [FIRST_DEPOSIT, SECOND_DEPOSIT]) {
          const messageSecret = Fr.random();
          const { event } = await portal.deposit(alice, amount, messageSecret);
          await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
          await portal.storeUnclaimedDeposit(alice, amount, messageSecret, event!.leafIndex);
        }
        expect(await portal.getPrivateBalance(alice)).toBe(OVER_CAP);
      }, TIMEOUT);

      it(
        'transfers at the cap, leaving a single sub-cap change note',
        async () => {
          // No single deposit covers the cap, so the transfer claims both: one recipient note exactly at the
          // cap and one change note of `OVER_CAP - TX_AMOUNT_CAP`, both within the cap.
          const result = await portal.transferOps(alice, bob, TX_AMOUNT_CAP).submit(alice);

          expect(result.tokenOperation.deposits).toHaveLength(2);
          // Bob's note plus Alice's single change note.
          expect(result.tokenOperation.createdNotes).toHaveLength(2);
          expect(await portal.getPrivateBalance(bob)).toBe(TX_AMOUNT_CAP);
          expect(await portal.getPrivateBalance(alice)).toBe(OVER_CAP - TX_AMOUNT_CAP);
        },
        TIMEOUT,
      );
    });

    describe('multi-withdrawal withdraw with (recipient, amount) collision', () => {
      let portal: Portal;

      // Two withdraws to the same L1 recipient for the same amount in one tx. Without the
      // contract-derived per-withdrawal randomness folded into the withdraw content hash, both would
      // produce identical outbox leaves and only one could ever be finalized on L1.
      const WITHDRAW_AMOUNT = 200n;
      const DEPOSIT_AMOUNT_MULTI = WITHDRAW_AMOUNT * 2n;

      beforeAll(async () => {
        portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT_MULTI });
      });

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
            initiation.tokenOperation.withdrawals[0].randomness.equals(
              initiation.tokenOperation.withdrawals[1].randomness,
            ),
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
  });
});
