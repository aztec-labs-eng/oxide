// This test is monstrous as it works with multiple portals but I am not sure testing multiple portals is even
// necessary here. TODO: Reconsider this and de-slopify.
//
// Multi-portal refund test running against the real `FrozenNotesRefundVerifier`. The shared setup deploys
// three independent portals (A, B, C) and funds Alice and Bob on them; each test freezes one portal, builds a
// real Noir proof against its frozen archive, and submits `refundFrozenNotes` on the matching L1 portal.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import { buildFrozenNotesRefundProof, getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type { FrozenNotesRefundFinalizationOutput, TeeSigner } from '@oxide/oxide-lib/types.js';

import { jest } from '@jest/globals';

import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

// The suite beforeAll deploys three fully-registered portals; under the 4s interval-mined L1 that
// alone takes ~10 minutes, so this suite runs on a doubled budget.
const TIMEOUT = 1_200_000;

const ALICE_DEPOSIT_AMOUNT_A = 1000n;
const ALICE_DEPOSIT_AMOUNT_B = 2500n;
const TRANSFER_AMOUNT = 600n;
const BOB_DEPOSIT_AMOUNT_B = 300n;

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_frozen_notes_refund', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portalA: Portal;
  let portalB: Portal;
  let portalC: Portal;
  let aztecNode: AztecNode;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let frozenArchive: ArchiveRef;
  // Alice's portal-A refund artifacts, reused by the cross-portal replay tests against portals B and C.
  let aliceProofForPortalA: Buffer;
  let aliceFinalizationForPortalA: FrozenNotesRefundFinalizationOutput;
  // Alice's refundable portal-A notes, snapshotted before her refund drains them on L1.
  let aliceNotesOnPortalA: NullificationEffectData[];
  // Bob's portal-B proof, kept so a later test can pair it with an unrelated finalization.
  let bobProofForPortalB: Buffer;
  // Captured before Alice's transfer to Bob nullifies it, so a test below can try to refund with it anyway.
  let aliceOriginalDepositOnPortalB: NullificationEffectData;
  // Bob's spendable notes on portal B, snapshotted before his refund.
  let bobNotesOnPortalB: NullificationEffectData[];
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** Build a frozen-notes refund proof + finalization, defaulting to the portal's freeze archive and all of
   *  `owner`'s spendable notes. */
  async function buildWithdrawalProof(
    portal: Portal,
    owner: AztecAddress,
    l1Recipient: EthAddress,
    opts: {
      archive?: ArchiveRef;
      notes?: NullificationEffectData[];
      signer?: TeeSigner;
      resolveSpendMetadata?: SpendMetadataResolver;
      expectedAmount?: bigint;
    } = {},
  ): Promise<{ proof: Buffer; finalization: FrozenNotesRefundFinalizationOutput }> {
    const archive = opts.archive ?? (await portal.getFrozenArchive());
    const resolveSpendMetadata = opts.resolveSpendMetadata ?? portal.resolveSpendMetadata;
    const notes =
      opts.notes ?? (await getRefundableFrozenNotes(portal.portal, portal.contract, owner, resolveSpendMetadata));
    const amount = notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
    if (opts.expectedAmount !== undefined && opts.expectedAmount !== amount) {
      throw new Error(`Expected refund amount ${opts.expectedAmount}, but spent notes sum to ${amount}`);
    }
    return buildFrozenNotesRefundProof(portal.portal, {
      node: aztecNode,
      signer: opts.signer ?? portal.signer,
      l2Token: portal.contract.address,
      archive,
      l1Recipient,
      processorTip: 0n,
      notes,
      resolveSpendMetadata,
    });
  }

  /** Submit a pre-built `(finalization, proof)` pair. `portal.refundFrozenNotes` builds a fresh proof per
   *  call, so it can't express the artifact-reuse cases below. */
  async function submitFrozenNotesRefund(
    portal: Portal,
    l1Recipient: EthAddress,
    amount: bigint,
    finalization: FrozenNotesRefundFinalizationOutput,
    proof: Buffer,
  ): Promise<void> {
    const { receipt } = await portal.portal.refundFrozenNotes(
      l1Recipient,
      amount,
      0n,
      finalization.nullifiers,
      proof,
      finalization.signature,
      { waitForReceipt: true },
    );
    logger.info(`[refund-gas] refundFrozenNotes (1 nullifier): real refund tx gasUsed=${receipt?.gasUsed}`);
  }

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    portalA = await factory.deployPortal({ mintAmount: ALICE_DEPOSIT_AMOUNT_A });
    // Portals B and C register portal A's TEE keys too, so the cross-portal replay tests below aren't
    // trivially gated by per-portal TEE registration. If a future change ever weakened the digest's
    // `l2Portal` binding, they would fall through to the next layer of defence instead of still reverting
    // with `UnregisteredTEE` for the wrong reason.
    portalB = await factory.deployPortal({
      mintAmount: ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B,
      signer: portalA.signer,
    });
    // Portal C differs from A only in its L2 contract: same token, same TEE. It holds no funds — the
    // cross-portal replay test just needs it to exist and be freezable. Sharing A's token keeps it off the
    // suite's pool, which binds one portal per token.
    portalC = await factory.deployPortal({
      token: portalA.token,
      signer: portalA.signer,
      pool: await rollupSetup.deployPool(),
    });
    ({ accounts, aztecNode } = rollupSetup.context);
    [alice, bob] = accounts;

    // To get the notes we deposit to one party and then we transfer to another (transfer performs the claim)
    logger.info("Deposits (each routed through the future note owner's counterparty)");
    const aliceNoteSecretA = Fr.random();
    const bobNoteSecretB = Fr.random();
    const aliceNoteSecretB = Fr.random();
    const aliceNoteDepositA = await portalA.deposit(bob, ALICE_DEPOSIT_AMOUNT_A, aliceNoteSecretA);
    const bobNoteDepositB = await portalB.deposit(alice, BOB_DEPOSIT_AMOUNT_B, bobNoteSecretB);
    const aliceNoteDepositB = await portalB.deposit(bob, ALICE_DEPOSIT_AMOUNT_B, aliceNoteSecretB);

    // Make the inbox messages consumable so the forwarding transfers can lazily claim the deposits.
    await rollupSetup.makeInboxMessageConsumable(
      aliceNoteDepositA.event!.messageKey,
      bobNoteDepositB.event!.messageKey,
      aliceNoteDepositB.event!.messageKey,
    );

    logger.info('Materializing the portal A note for Alice');
    await portalA.storeUnclaimedDeposit(
      bob,
      ALICE_DEPOSIT_AMOUNT_A,
      aliceNoteSecretA,
      aliceNoteDepositA.event!.leafIndex,
    );
    await portalA.transfer(bob, alice, ALICE_DEPOSIT_AMOUNT_A);

    logger.info('Materializing the portal B note for Bob');
    await portalB.storeUnclaimedDeposit(alice, BOB_DEPOSIT_AMOUNT_B, bobNoteSecretB, bobNoteDepositB.event!.leafIndex);
    await portalB.transfer(alice, bob, BOB_DEPOSIT_AMOUNT_B);

    logger.info('Materializing the portal B note for Alice');
    await portalB.storeUnclaimedDeposit(
      bob,
      ALICE_DEPOSIT_AMOUNT_B,
      aliceNoteSecretB,
      aliceNoteDepositB.event!.leafIndex,
    );
    await portalB.transfer(bob, alice, ALICE_DEPOSIT_AMOUNT_B);

    // Capture Alice's spendable note on portal B *before* the transfer nullifies it, so the test
    // below can attempt to build a refund proof with the (now-nullified) note.
    const aliceNotesBeforeTransfer = await getRefundableFrozenNotes(
      portalB.portal,
      portalB.contract,
      alice,
      portalB.resolveSpendMetadata,
    );
    expect(aliceNotesBeforeTransfer).toHaveLength(1);
    aliceOriginalDepositOnPortalB = aliceNotesBeforeTransfer[0];

    logger.info(`Alice transfers ${TRANSFER_AMOUNT} on portal B to Bob`);
    const lastSetupReceipt = await portalB.transfer(alice, bob, TRANSFER_AMOUNT);

    // Sanity-check L2 balances + L1 portal balances before freezing.
    expect(await portalA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT_A);
    expect(await portalA.getPrivateBalance(bob)).toBe(0n);
    expect(await portalB.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT);
    expect(await portalB.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT + BOB_DEPOSIT_AMOUNT_B);
    expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);
    expect(await portalB.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B);

    // Wait for the last setup tx to be proven so each test's `portal.freeze()` captures an archive that
    // includes all of the deposits, the materializing transfers, and the transfer above.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(lastSetupReceipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  describe('refund from portal A', () => {
    beforeAll(async () => {
      // Build against the rollup's current proven archive — exactly what portal A freezes to two tests
      // down, since nothing advances the proven state in between. The same artifacts are therefore
      // rejected pre-freeze and accepted post-freeze.
      const provenCheckpointNumber = await rollupSetup.rollup.getProvenCheckpointNumber();
      const provenArchiveRoot = await rollupSetup.rollup.archiveAt(provenCheckpointNumber);
      frozenArchive = await resolveArchive(rollupSetup.context.aztecNode, provenArchiveRoot);

      // The negative tests below run after Alice's refund has drained these on L1, so snapshot them now.
      aliceNotesOnPortalA = await getRefundableFrozenNotes(
        portalA.portal,
        portalA.contract,
        alice,
        portalA.resolveSpendMetadata,
      );

      const { proof, finalization } = await buildWithdrawalProof(portalA, alice, ALICE_L1_RECIPIENT, {
        archive: frozenArchive,
        notes: aliceNotesOnPortalA,
        expectedAmount: ALICE_DEPOSIT_AMOUNT_A,
      });
      aliceProofForPortalA = proof;
      aliceFinalizationForPortalA = finalization;
    });

    it(
      'Alice cannot refundFrozenNotes from portal A before it is frozen',
      async () => {
        // The portal must reject on the freeze check, before any proof verification happens.
        await expect(
          submitFrozenNotesRefund(
            portalA,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForPortalA,
            aliceProofForPortalA,
          ),
        ).rejects.toThrow(/NotFrozen/);

        expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);
      },
      TIMEOUT,
    );

    it(
      'Alice refunds 1 frozen note from portal A by reusing the previous proof + signature',
      async () => {
        const frozenArchiveRoot = await portalA.freeze();
        expect(frozenArchiveRoot).toEqual(frozenArchive.root);

        expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
        expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);

        logger.info('Re-submitting the same proof + signature now that portal A is frozen');
        await submitFrozenNotesRefund(
          portalA,
          ALICE_L1_RECIPIENT,
          ALICE_DEPOSIT_AMOUNT_A,
          aliceFinalizationForPortalA,
          aliceProofForPortalA,
        );

        expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(ALICE_DEPOSIT_AMOUNT_A);
        // Portal A held only Alice's deposit, so it is now empty.
        expect(await portalA.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );

    it(
      'Alice cannot replay the same proof + signature to withdraw again',
      async () => {
        // The nullifiers in this finalization were recorded as spent by the previous test. That check runs
        // independently of proof validity, and it is what stops a double-claim.
        await expect(
          submitFrozenNotesRefund(
            portalA,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForPortalA,
            aliceProofForPortalA,
          ),
        ).rejects.toThrow(/RefundNullifierAlreadySpent/);

        // No funds moved.
        expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(ALICE_DEPOSIT_AMOUNT_A);
        expect(await portalA.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );

    it(
      "TEE refuses to sign when the spend's masterNullifierHidingKey doesn't hash to the owner's npk_m_hash",
      async () => {
        // The owner address preimage commits to `npkMHash`, and the TEE rejects a spend whose supplied
        // `masterNullifierHidingKey` doesn't rederive it — an attacker can't substitute their own master key
        // and keep the rest of the witness honest. Nothing upstream of the TEE catches this: a tampered
        // nullifier still admits a non-inclusion witness precisely because it is not in the tree.
        const tamperedResolver: SpendMetadataResolver = async nullified => {
          const original = await portalA.resolveSpendMetadata(nullified);
          return { ...original, masterNullifierHidingKey: GrumpkinScalar.random() };
        };

        await expect(
          buildWithdrawalProof(portalA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            notes: aliceNotesOnPortalA,
            resolveSpendMetadata: tamperedResolver,
          }),
        ).rejects.toThrow(/Master nullifier hiding key does not hash to the npk_m_hash/);
      },
      TIMEOUT,
    );

    it(
      "TEE refuses to sign when the spend's masterTaggingSecretKey doesn't derive a tpk_m that matches tpk_m_hash",
      async () => {
        // Second authorization factor: each spent note needs a Grumpkin-Schnorr signature under the owner's
        // master tagging public key, and the TEE rejects a `tpk_m` that doesn't hash to the address-bound
        // `tpkMHash`. A leaked `nhk_m` alone therefore cannot refund a note — the prover also needs `tsk_m`.
        const tamperedResolver: SpendMetadataResolver = async nullified => {
          const original = await portalA.resolveSpendMetadata(nullified);
          return { ...original, masterTaggingSecretKey: GrumpkinScalar.random() };
        };

        await expect(
          buildWithdrawalProof(portalA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            notes: aliceNotesOnPortalA,
            resolveSpendMetadata: tamperedResolver,
          }),
        ).rejects.toThrow(/tpk_m does not hash to its address-bound tpk_m_hash/);
      },
      TIMEOUT,
    );
  });

  describe('refund from portal B', () => {
    beforeAll(async () => {
      logger.info(`Freezing OxidePortal at ${portalB.portal.address}`);
      const frozenArchiveRoot = await portalB.freeze();

      // The proven state hasn't moved, so B freezes to the same archive portal A did.
      expect(frozenArchiveRoot).toEqual(frozenArchive.root);
    });

    it(
      "Alice cannot use portal A's proof + signature to withdraw from portal B",
      async () => {
        // The refund signature binds to `l2Portal` in the digest's public inputs. Portal B rebuilds that
        // digest from its own L2 contract, so even sharing A's TEE keys, A's signature recovers to a junk
        // address and B rejects it before reaching the proof check.
        const portalBalanceBefore = await portalB.getPortalBalance();
        const aliceL1BalanceBefore = await portalB.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(
            portalB,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForPortalA,
            aliceProofForPortalA,
          ),
        ).rejects.toThrow(/UnregisteredTEE/);

        // No funds moved.
        expect(await portalB.getPortalBalance()).toBe(portalBalanceBefore);
        expect(await portalB.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(aliceL1BalanceBefore);
      },
      TIMEOUT,
    );

    it("Alice's original full deposit on portal B is no longer spendable after the transfer", async () => {
      // The `TRANSFER_AMOUNT` transfer to Bob in beforeAll nullified Alice's original portal-B note, leaving
      // only the change note. Nullified notes are structurally absent from `getRefundableFrozenNotes` —
      // there is no API to ask for one.
      const frozenNotesRefundCandidates = await getRefundableFrozenNotes(
        portalB.portal,
        portalB.contract,
        alice,
        portalB.resolveSpendMetadata,
      );
      expect(frozenNotesRefundCandidates).toHaveLength(1);
      expect(frozenNotesRefundCandidates[0].amount.toBigInt()).toBe(ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT);

      // Feeding the nullified note straight into the proof builder must fail too: its nullifier is in the
      // L2 nullifier tree, so no non-membership witness exists.
      await expect(
        buildWithdrawalProof(portalB, alice, ALICE_L1_RECIPIENT, { notes: [aliceOriginalDepositOnPortalB] }),
      ).rejects.toThrow(/Could not compute low-nullifier witness.*Cannot prove nullifier non-inclusion/);
    });

    it(
      'Bob refunds 2 frozen notes from portal B (his own deposit + transfer from Alice)',
      async () => {
        expect(await portalB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await portalB.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B);

        // Snapshot Bob's spendable notes before the refund drains them.
        bobNotesOnPortalB = await getRefundableFrozenNotes(
          portalB.portal,
          portalB.contract,
          bob,
          portalB.resolveSpendMetadata,
        );
        expect(bobNotesOnPortalB).toHaveLength(2);

        // Bob's own deposit plus the transfer from Alice.
        const amount = TRANSFER_AMOUNT + BOB_DEPOSIT_AMOUNT_B;
        const { proof, finalization } = await buildWithdrawalProof(portalB, bob, BOB_L1_RECIPIENT, {
          notes: bobNotesOnPortalB,
          expectedAmount: amount,
        });
        expect(finalization.nullifiers.length).toBe(2);

        // Stash the proof for the verifier-rejection test below.
        bobProofForPortalB = proof;

        logger.info('Submitting OxidePortal.refundFrozenNotes with real proof + verifier');
        await submitFrozenNotesRefund(portalB, BOB_L1_RECIPIENT, amount, finalization, proof);

        expect(await portalB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(amount);
        expect(await portalB.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B - amount);

        // Both of Bob's notes are drained on L1, so they drop out of the live candidate set.
        expect(
          await getRefundableFrozenNotes(portalB.portal, portalB.contract, bob, portalB.resolveSpendMetadata),
        ).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'Bob cannot refund a frozen note after he has already refunded his entire balance',
      async () => {
        const portalBalanceBefore = await portalB.getPortalBalance();
        const bobL1BalanceBefore = await portalB.getPublicTokenBalance(BOB_L1_RECIPIENT);

        // Build a fresh proof for a note the previous test already refunded.
        const depositNote = bobNotesOnPortalB.find(n => n.amount.toBigInt() === BOB_DEPOSIT_AMOUNT_B);
        if (!depositNote) {
          throw new Error(
            `Could not locate Bob's ${BOB_DEPOSIT_AMOUNT_B} deposit note among ${bobNotesOnPortalB.length}`,
          );
        }
        const { proof, finalization } = await buildWithdrawalProof(portalB, bob, BOB_L1_RECIPIENT, {
          notes: [depositNote],
          expectedAmount: BOB_DEPOSIT_AMOUNT_B,
        });
        expect(finalization.nullifiers.length).toBe(1);

        await expect(
          submitFrozenNotesRefund(portalB, BOB_L1_RECIPIENT, BOB_DEPOSIT_AMOUNT_B, finalization, proof),
        ).rejects.toThrow(/RefundNullifierAlreadySpent/);

        // No funds moved.
        expect(await portalB.getPortalBalance()).toBe(portalBalanceBefore);
        expect(await portalB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobL1BalanceBefore);
      },
      TIMEOUT,
    );

    it(
      'HonkVerifier rejects when a finalization is paired with the wrong proof',
      async () => {
        // Verifier rejection is only reachable when the signature does recover to a registered TEE but the
        // proof bytes commit to different public inputs — every other negative test here reverts at
        // `UnregisteredTEE` or earlier. So: a genuine portal-B finalization for Alice's change note, paired
        // with Bob's proof bytes.
        //
        // On a public-inputs mismatch the verifier reverts internally with `SumcheckFailed()` (selector
        // `0x9fc3a218`) rather than returning false, so that error bubbles up instead of the portal's
        // `InvalidFrozenNotesRefundProof()`. The selector isn't on OxidePortal's ABI, so viem may surface it
        // as raw bytes — match either form.
        const aliceAmount = ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT;
        const { finalization } = await buildWithdrawalProof(portalB, alice, ALICE_L1_RECIPIENT, {
          expectedAmount: aliceAmount,
        });

        const portalBalanceBefore = await portalB.getPortalBalance();
        const aliceL1BalanceBefore = await portalB.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(portalB, ALICE_L1_RECIPIENT, aliceAmount, finalization, bobProofForPortalB),
        ).rejects.toThrow(/SumcheckFailed|0x9fc3a218|InvalidFrozenNotesRefundProof/);

        // The revert rolled back the per-nullifier spent writes, so Alice's note stays refundable.
        expect(await portalB.getPortalBalance()).toBe(portalBalanceBefore);
        expect(await portalB.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(aliceL1BalanceBefore);
      },
      TIMEOUT,
    );
  });

  describe('refund from portal C (shared underlying token as portal A)', () => {
    it(
      "Alice cannot use portal A's proof + signature to withdraw from portal C",
      async () => {
        // C shares A's token and A's TEE keys, so the L2 portal address is the only thing distinguishing
        // them — and that alone is enough for C to reject A's signature.
        await portalC.freeze();

        const portalBalanceBefore = await portalC.getPortalBalance();
        const aliceL1BalanceBefore = await portalC.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(
            portalC,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForPortalA,
            aliceProofForPortalA,
          ),
        ).rejects.toThrow(/UnregisteredTEE/);

        // No funds moved on portal C — and Alice's L1 balance on the shared token is unchanged.
        expect(await portalC.getPortalBalance()).toBe(portalBalanceBefore);
        expect(await portalC.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(aliceL1BalanceBefore);
      },
      TIMEOUT,
    );

    it(
      "Portal C's TEE refuses to sign a finalization for Alice's portal-A notes",
      async () => {
        // The defence that complements the L1-side binding above: the TEE silos note hashes with its own
        // `l2Portal`, so C's recomputation never matches an A-siloed note hash and C refuses to sign. A
        // cross-portal replay therefore cannot even produce a signature to submit.
        await expect(
          buildWithdrawalProof(portalA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            notes: aliceNotesOnPortalA,
            signer: portalC.signer,
          }),
        ).rejects.toThrow(/Unique note hash not found/);
      },
      TIMEOUT,
    );
  });

  describe('discovery for balances the per-tx cap would block', () => {
    // Regression for the frozen-notes refund discovery step: a user could not refund frozen notes
    // when sum(unspent_notes) > TX_AMOUNT_CAP.
    let overCapPortal: Portal;

    // Two in-cap notes summing to just over the per-tx cap.
    const FIRST_NOTE = TX_AMOUNT_CAP - 1n;
    const SECOND_NOTE = TX_AMOUNT_CAP - 10n;
    const OVER_CAP = FIRST_NOTE + SECOND_NOTE;

    // Materialize a settled note for `recipient` — only a transfer claims a deposit and mints a fresh note.
    async function materializeNote(portal: Portal, sender: AztecAddress, recipient: AztecAddress, amount: bigint) {
      const secret = Fr.random();
      const deposit = await portal.deposit(sender, amount, secret);
      await rollupSetup.makeInboxMessageConsumable(deposit.event!.messageKey);
      await portal.storeUnclaimedDeposit(sender, amount, secret, deposit.event!.leafIndex);
      await portal.transfer(sender, recipient, amount);
    }

    beforeAll(async () => {
      overCapPortal = await factory.deployPortal({ mintAmount: OVER_CAP });
      for (const amount of [FIRST_NOTE, SECOND_NOTE]) {
        await materializeNote(overCapPortal, bob, alice, amount);
      }
      expect(await overCapPortal.getPrivateBalance(alice)).toBe(OVER_CAP);
      await overCapPortal.freeze();
    }, TIMEOUT);

    it(
      'enumerates every note of an over-cap balance',
      async () => {
        const notes = await getRefundableFrozenNotes(
          overCapPortal.portal,
          overCapPortal.contract,
          alice,
          overCapPortal.resolveSpendMetadata,
        );
        expect(notes).toHaveLength(2);
        expect(notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n)).toBe(OVER_CAP);
        // Each note is itself within the per-tx cap, so a cap-aware builder can pack them into valid refunds.
        for (const note of notes) {
          expect(note.amount.toBigInt()).toBeLessThanOrEqual(TX_AMOUNT_CAP);
        }
      },
      TIMEOUT,
    );
  });
});
