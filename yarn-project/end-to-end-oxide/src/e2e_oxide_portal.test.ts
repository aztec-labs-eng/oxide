// End-to-end deposit -> store-unclaimed-deposit -> lazy claim (transfer) -> withdraw lifecycle for
// the oxide portal. Deposits are never claimed by a dedicated call: the recipient records them in
// their PXE via the `store_unclaimed_deposit` utility (they count toward `balance_of_private`
// immediately) and the first spend that needs their value consumes the L1 -> L2 message inside
// `_subtract_balance`.
import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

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

  describe('One action at a time: deposit -> store -> transfer (lazy claim) -> withdraw', () => {
    const PortalWithdrawalScenario = {
      NormalWithdraw: 'normal-withdraw',
      PublishedWithdraw: 'published-withdraw',
      FrozenWithdraw: 'frozen-withdraw',
    } as const;

    type PortalWithdrawalScenario = (typeof PortalWithdrawalScenario)[keyof typeof PortalWithdrawalScenario];

    const portalWithdrawalCases: { name: string; scenario: PortalWithdrawalScenario }[] = [
      {
        name: 'withdraws to L1 Bob',
        scenario: PortalWithdrawalScenario.NormalWithdraw,
      },
      {
        name: 'withdraws to L1 Bob via published withdrawal',
        scenario: PortalWithdrawalScenario.PublishedWithdraw,
      },
      {
        name: 'claims after freeze',
        scenario: PortalWithdrawalScenario.FrozenWithdraw,
      },
    ];

    it.each(portalWithdrawalCases)(
      'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob $name',
      async ({ scenario }) => {
        // Each scenario gets its own portal so the freeze/withdraw paths don't bleed across tests.
        const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
        expect(await portal.getPrivateBalance(alice)).toBe(0n);
        expect(await portal.getPortalBalance()).toBe(0n);

        logger.info('Alice deposits and stores the unclaimed deposit');
        const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
        // Alice holds no notes yet — the reported balance is entirely the stored unclaimed
        // deposit, and it is visible only to its recipient.
        expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
        expect(await portal.getPrivateBalance(bob)).toBe(0n);
        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

        logger.info('Alice transfers to Bob on L2, lazily claiming the deposit');
        const transferResult = await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);
        // The transfer was funded by the deposit, not by notes: the spend consumed the L1 -> L2
        // message and the TEE signed over exactly one deposit claim.
        expect(transferResult.tokenOperation.deposits).toHaveLength(1);
        expect(transferResult.tokenOperation.spentNotes).toHaveLength(0);
        expect(await portal.getPrivateBalance(alice)).toBe(0n);
        expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

        const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

        logger.info('Bob withdraws to L1 Bob');
        const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
        // Wait for the withdraw block to be proven: in the frozen-withdraw path it MUST land
        // before `freeze()` so the captured archive includes the withdraw (otherwise the operation's
        // anchor block isn't in the freeze archive); in the normal path the outbox witness lookup
        // inside `completeWithdraw` would otherwise spin until it times out.
        logger.info('Waiting for withdraw to be proven');
        await rollupSetup.waitForReceiptProven(initiation.receipt);

        expect(await portal.getPrivateBalance(bob)).toBe(0n);
        expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobBalanceBefore);

        if (scenario === PortalWithdrawalScenario.FrozenWithdraw) {
          logger.info('Freezing TEEPortal');
          await portal.freeze();
          await portal.completeFrozenWithdraw(initiation, 0 /* withdrawal_index */);
        } else if (scenario === PortalWithdrawalScenario.PublishedWithdraw) {
          // Only the burn tx hash is passed through — `completeWithdrawPublished` rebuilds everything
          // else from on-chain state, including the withdrawal signature.
          logger.info('Finalising via withdrawPublished (burn tx hash only)');
          await portal.completeWithdrawPublished(initiation.receipt.txHash, 0 /* withdrawal_index */);
        } else {
          await portal.completeWithdraw(initiation, 0 /* withdrawal_index */);
        }

        // Verify the L1 balance of the recipient and the portal balance after the withdrawal.
        expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT);
        expect(await portal.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );
  });

  describe('Lazy claiming behavior', () => {
    let portal: Portal;

    const FIRST_DEPOSIT = 300n;
    const SECOND_DEPOSIT = 200n;
    const FIRST_TRANSFER = 120n;
    const SECOND_TRANSFER = 100n;

    // Captured by the first test so the store-after-consume test can replay the exact same deposit.
    let firstDepositMessageSecret: Awaited<ReturnType<Portal['deposit']>>['messageSecret'];
    let firstDepositLeafIndex: bigint;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: FIRST_DEPOSIT + SECOND_DEPOSIT });
    });

    it('a stored deposit counts toward its recipient balance only', async () => {
      const { messageSecret, event } = await portal.deposit(alice, FIRST_DEPOSIT);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      firstDepositMessageSecret = messageSecret;
      firstDepositLeafIndex = event!.leafIndex;

      await portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, messageSecret, firstDepositLeafIndex);

      expect(await portal.getPrivateBalance(alice)).toBe(FIRST_DEPOSIT);
      // Owner filtering: the entry sits in the same PXE, but only its recipient's balance reports it.
      expect(await portal.getPrivateBalance(bob)).toBe(0n);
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

    it('spends real notes preferentially, leaving stored deposits untouched', async () => {
      const { messageSecret, event } = await portal.deposit(alice, SECOND_DEPOSIT);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      await portal.storeUnclaimedDeposit(alice, SECOND_DEPOSIT, messageSecret, event!.leafIndex);
      expect(await portal.getPrivateBalance(alice)).toBe(FIRST_DEPOSIT - FIRST_TRANSFER + SECOND_DEPOSIT);

      // Alice's change note from the previous transfer covers this amount on its own, so the
      // spend must not touch the stored deposit.
      const result = await portal.transferOps(alice, bob, SECOND_TRANSFER).submit(alice);

      expect(result.tokenOperation.deposits).toHaveLength(0);
      // The stored deposit survived the spend: it still counts toward Alice's balance.
      expect(await portal.getPrivateBalance(alice)).toBe(
        FIRST_DEPOSIT - FIRST_TRANSFER - SECOND_TRANSFER + SECOND_DEPOSIT,
      );
      expect(await portal.getPrivateBalance(bob)).toBe(FIRST_TRANSFER + SECOND_TRANSFER);

      // Prove the chain up to here. Without this, every block this describe produced stays in
      // one unproven epoch together with the next describes' blocks, and that epoch's proof
      // outgrows the rollup's proof-submission window — the rollup then prunes the unproven
      // chain and the later `waitForReceiptProven` calls time out on reorged receipts.
      await rollupSetup.waitForReceiptProven(result.receipt);
    });
  });

  describe('Multiple operations in a single tx', () => {
    describe('without squashing', () => {
      let portal: Portal;

      beforeAll(async () => {
        portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      });

      it('Alice claims 2 deposits in one transfer', async () => {
        const DEPOSIT_AMOUNT_0 = 123n;
        const DEPOSIT_AMOUNT_1 = 45n;
        // Larger than either deposit alone, so a single transfer must claim both.
        const TRANSFER_AMOUNT = 150n;

        const deposit0 = await portal.deposit(alice, DEPOSIT_AMOUNT_0);
        await rollupSetup.makeInboxMessageConsumable(deposit0.event!.messageKey);

        const deposit1 = await portal.deposit(alice, DEPOSIT_AMOUNT_1);
        await rollupSetup.makeInboxMessageConsumable(deposit1.event!.messageKey);

        await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT_0, deposit0.messageSecret, deposit0.event!.leafIndex);
        await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT_1, deposit1.messageSecret, deposit1.event!.leafIndex);

        expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1);

        const result = await portal.transferOps(alice, bob, TRANSFER_AMOUNT).submit(alice);

        expect(result.tokenOperation.deposits).toHaveLength(2);
        expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1 - TRANSFER_AMOUNT);
        expect(await portal.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT);
      });
    });

    describe('with squashing', () => {
      let portal: Portal;

      const ALICE_DEPOSIT_AMOUNT = 400n;
      const BOB_DEPOSIT_AMOUNT = DEPOSIT_AMOUNT - ALICE_DEPOSIT_AMOUNT;
      const TRANSFER_AMOUNT = 150n;
      const SECOND_TRANSFER_AMOUNT = 100n;

      beforeAll(async () => {
        portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      });

      it(
        'L1 Alice deposits, then transfers twice to Bob in one tx — a transient pair is squashed',
        async () => {
          const { messageSecret, event } = await portal.deposit(alice, ALICE_DEPOSIT_AMOUNT);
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

      it('follow-up: Bob can lazily claim his deposit while spending his notes', async () => {
        const WITHDRAW_AMOUNT = 123n;

        const { messageSecret, event } = await portal.deposit(bob, BOB_DEPOSIT_AMOUNT);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await portal.storeUnclaimedDeposit(bob, BOB_DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);

        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);
        // Bob's total balance is DEPOSIT_AMOUNT: his notes from the transfers above plus the
        // stored deposit.
        expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);

        const initiation = await portal
          // The withdraw is covered by Bob's notes; the transfer exhausts the rest of them and
          // lazily claims the stored deposit for the remainder. The withdraw's change note is
          // spent (squashed) by the transfer in the same tx.
          .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
          .transferOps(bob, alice, DEPOSIT_AMOUNT - WITHDRAW_AMOUNT)
          .submit(bob);

        expect(initiation.tokenOperation.deposits).toHaveLength(1);
        expect(await portal.getPrivateBalance(bob)).toBe(0n);
        expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT - WITHDRAW_AMOUNT);
        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

        await rollupSetup.waitForReceiptProven(initiation.receipt);

        await portal.completeWithdraw(initiation, 0 /* withdrawal_index */);

        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT - WITHDRAW_AMOUNT);
      });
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
          // Deposit + store to give Bob enough balance for two equal withdraws; the first withdraw
          // lazily claims the deposit.
          const { messageSecret, event } = await portal.deposit(bob, DEPOSIT_AMOUNT_MULTI);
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
