import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory, TX_AMOUNT_CAP } from '../test_utils/portal/portal_factory.js';
import { type PortalTestRollup, createPortalTestRollup } from '../test_utils/rollup/light_rollup_setup.js';

// The rollup boot + per-portal deploys exceed the default budget on 2-core CI runners.
const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

describe('Multiple operations in a single tx', () => {
  let rollupSetup: PortalTestRollup;
  let factory: PortalFactory;
  let alice: AztecAddress;
  let bob: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // Automine does not prove, so with the default one-epoch proof window the archiver prunes the chain mid-suite.
    rollupSetup = await createPortalTestRollup({ setupOptions: { aztecProofSubmissionEpochs: 16 } });
    factory = new PortalFactory(rollupSetup);
    [alice, bob] = rollupSetup.context.accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  describe('exact spends', () => {
    let portal: Portal;

    beforeAll(async () => {
      portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
    });

    it('Alice spends 2 deposits across 2 transfers in one tx', async () => {
      const DEPOSIT_AMOUNT_0 = 123n;
      const DEPOSIT_AMOUNT_1 = 45n;

      const deposit0 = await portal.depositFor(alice, DEPOSIT_AMOUNT_0);
      await rollupSetup.makeInboxMessageConsumable(deposit0.messageKey);

      const deposit1 = await portal.depositFor(alice, DEPOSIT_AMOUNT_1);
      await rollupSetup.makeInboxMessageConsumable(deposit1.messageKey);

      await portal.store(deposit0);
      await portal.store(deposit1);

      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1);

      // Each transfer spends exactly one deposit, so its change is 0.
      const result = await portal
        .transferOps(alice, bob, DEPOSIT_AMOUNT_0)
        .transferOps(alice, bob, DEPOSIT_AMOUNT_1)
        .submit(alice);

      expect(result.tokenOperation.deposits).toHaveLength(2);
      expect(result.tokenOperation.spentNotes).toHaveLength(0);
      // One note per transfer to Bob, and the 0 change note of the second transfer to Alice. The second transfer spends
      // the 0 change note of the first transfer, so that pair is squashed.
      expect(result.tokenOperation.createdNotes).toHaveLength(3);
      expect(result.tokenOperation.createdNotes.filter(note => note.amount === 0n)).toHaveLength(1);

      expect(await portal.getPrivateBalance(alice)).toBe(0n);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1);

      // The 0 change note is not delivered, so Alice's wallet holds no note.
      const { offchainEffects } = await portal.contract.methods
        .enumerate_owned_notes(alice, 0)
        .simulate({ from: alice });
      expect(offchainEffects).toHaveLength(0);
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
        await portal.depositAndStore(alice, ALICE_DEPOSIT_AMOUNT);

        // The first transfer spends the deposit and creates Alice's change note; the second
        // transfer spends that change note in the same tx and phase. `collectAccountingEffects`
        // squashes the create+nullify pair, so the TEE signs only the surviving notes. A
        // zero-filled signature capsule is supplied for the squashed-out (transient) insertion
        // so strict-mode `load_signature` still finds something — the note never lands in
        // anyone's PXE so `validate_note` never runs.
        const result = await portal
          .transferOps(alice, bob, TRANSFER_AMOUNT)
          .transferOps(alice, bob, SECOND_TRANSFER_AMOUNT)
          .submit(alice);

        // Surviving effects: the deposit spend, Bob's two notes, and Alice's final change note.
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

  describe('private logs of exact spends', () => {
    // An observer must not tell an exact spend from a spend with change by the private logs that the tx publishes.
    const L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

    /**
     * A new portal where Alice holds a stored deposit of each amount. Each case compares two txs on their own portals,
     * so that the notes of one tx do not change what the other tx spends.
     */
    async function portalWithDeposits(...amounts: bigint[]): Promise<Portal> {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      for (const amount of amounts) {
        await portal.depositAndStore(alice, amount);
      }
      return portal;
    }

    /** The emitted lengths of the private logs that the tx published, sorted. */
    async function privateLogLengths(txHash: TxHash): Promise<number[]> {
      const effect = await rollupSetup.context.aztecNode.getTxEffect(txHash);
      if (!effect) {
        throw new Error(`No tx effect for tx ${txHash}`);
      }
      return effect.data.privateLogs.map(log => log.emittedLength).sort((a, b) => a - b);
    }

    it('an exact transfer publishes the same private logs as a transfer with change', async () => {
      const exact = await (await portalWithDeposits(100n)).transfer(alice, bob, 100n);
      const withChange = await (await portalWithDeposits(100n)).transfer(alice, bob, 60n);

      expect(await privateLogLengths(exact.txHash)).toEqual(await privateLogLengths(withChange.txHash));
    });

    it('a squashed 0 change note publishes the same private logs as a squashed change note', async () => {
      // In each tx, the first transfer spends the first deposit. The second transfer spends the change note of the
      // first transfer, which is squashed, and the second deposit.
      const exact = await (await portalWithDeposits(100n, 80n))
        .transferOps(alice, bob, 100n)
        .transferOps(alice, bob, 50n)
        .submit(alice);
      const withChange = await (await portalWithDeposits(130n, 80n))
        .transferOps(alice, bob, 100n)
        .transferOps(alice, bob, 50n)
        .submit(alice);

      for (const { tokenOperation } of [exact, withChange]) {
        expect(tokenOperation.deposits).toHaveLength(2);
        expect(tokenOperation.spentNotes).toHaveLength(0);
        expect(tokenOperation.createdNotes).toHaveLength(3);
      }
      expect(await privateLogLengths(exact.receipt.txHash)).toEqual(await privateLogLengths(withChange.receipt.txHash));
    });

    it('an exact withdrawal publishes the same private logs as a withdrawal with change', async () => {
      const exact = await (await portalWithDeposits(100n)).withdraw(alice, L1_RECIPIENT, 100n);
      const withChange = await (await portalWithDeposits(100n)).withdraw(alice, L1_RECIPIENT, 60n);

      expect(await privateLogLengths(exact.receipt.txHash)).toEqual(await privateLogLengths(withChange.receipt.txHash));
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
        await portal.depositAndStore(alice, amount);
      }
      expect(await portal.getPrivateBalance(alice)).toBe(OVER_CAP);
    }, TIMEOUT);

    it(
      'transfers at the cap, leaving a single sub-cap change note',
      async () => {
        // No single deposit covers the cap, so the transfer spends both: one recipient note exactly at the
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
