import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// The rollup boot + per-portal deploys exceed the default budget on 2-core CI runners.
const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

describe('Multiple operations in a single tx', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let alice: AztecAddress;
  let bob: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    [alice, bob] = rollupSetup.context.accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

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
        const sharedSecretSalt = Fr.random();
        const { event } = await portal.deposit(alice, ALICE_DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await portal.storeUnclaimedDeposit(alice, ALICE_DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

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
        const sharedSecretSalt = Fr.random();
        const { event } = await portal.deposit(alice, amount, sharedSecretSalt);
        await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
        await portal.storeUnclaimedDeposit(alice, amount, sharedSecretSalt, event!.leafIndex);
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
});
