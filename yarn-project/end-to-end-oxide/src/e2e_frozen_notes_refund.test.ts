// Multi-bridge refund test that exercises the *real* `FrozenNotesRefundVerifier.sol::HonkVerifier`
// (regenerated from the refund circuit's vk) end-to-end. The shared setup deploys two independent
// bridges (A, B), funds Alice on A, funds Alice on B then transfers all of it to Bob, and funds Bob on B.
// Each test then freezes one bridge, builds a real Noir proof against its frozen archive, and submits
// `refundFrozenNotes` on the corresponding L1 portal.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import {
  buildFrozenNotesRefundProof,
  getFrozenNotesRefundCandidates,
  isFrozenNoteWithdrawn,
} from '@oxide/oxide-client/frozen_notes.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import type { FrozenNotesRefundFinalizationOutput, TeeSigner } from '@oxide/oxide-lib/types.js';

import { jest } from '@jest/globals';

import type { Bridge } from './test_utils/bridge.js';
import { BridgeFactory } from './test_utils/bridge_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const ALICE_DEPOSIT_AMOUNT_A = 1000n;
const ALICE_DEPOSIT_AMOUNT_B = 2500n;
const TRANSFER_AMOUNT = 600n;
const BOB_DEPOSIT_AMOUNT_B = 300n;

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_oxide_escape', () => {
  let rollupSetup: RollupSetup;
  let factory: BridgeFactory;
  let bridgeA: Bridge;
  let bridgeB: Bridge;
  let bridgeC: Bridge;
  let aztecNode: AztecNode;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let frozenArchive: ArchiveRef;
  // Alice's bridge-A escape artifacts are built in the inner describe's `beforeAll` and used in
  // both the inner tests AND the cross-bridge replay test that runs at the outer level after
  // bridge B is frozen — so they live at the outer scope.
  let aliceProofForBridgeA: Buffer;
  let aliceFinalizationForBridgeA: FrozenNotesRefundFinalizationOutput;
  // Bob's bridge-B proof is saved out of his escape test so a later test can submit it paired with
  // an unrelated finalization to exercise the verifier rejection path in isolation.
  let bobProofForBridgeB: Buffer;
  // Captured right before Alice's transfer to Bob so the test below can try to escape with a note
  // whose nullifier has since been written into the L2 nullifier tree by the transfer.
  let aliceOriginalDepositOnBridgeB: NullificationEffectData;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** Build a frozen-notes refund proof + finalization through `oxide-client`. Resolves the
   *  archive (default: bridge's freeze archive) and notes (default: all of `owner`'s spendable
   *  notes) before delegating to `buildFrozenNotesRefundProof`. */
  async function buildWithdrawalProof(
    bridge: Bridge,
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
    const archive = opts.archive ?? (await bridge.getFrozenArchive());
    const notes = opts.notes ?? (await getFrozenNotesRefundCandidates(bridge.contract, owner));
    const amount = notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
    if (opts.expectedAmount !== undefined && opts.expectedAmount !== amount) {
      throw new Error(`Expected escape amount ${opts.expectedAmount}, but spent notes sum to ${amount}`);
    }
    return buildFrozenNotesRefundProof(bridge.portal, {
      node: aztecNode,
      signer: opts.signer ?? bridge.signer,
      contract: bridge.contract.address,
      archive,
      owner,
      l1Recipient,
      notes,
      resolveSpendMetadata: opts.resolveSpendMetadata ?? bridge.resolveSpendMetadata,
    });
  }

  /** Submit a pre-built `(finalization, proof)` pair via the portal directly. Used by tests
   *  that check artifact-reuse semantics (pre-freeze rejection, post-freeze acceptance, cross-
   *  bridge replay, mismatched proof, etc.) where `bridge.refundFrozenNotes` — which builds a
   *  fresh proof each call — wouldn't give the right semantics. */
  async function submitFrozenNotesRefund(
    bridge: Bridge,
    l1Recipient: EthAddress,
    amount: bigint,
    finalization: FrozenNotesRefundFinalizationOutput,
    proof: Buffer,
  ): Promise<void> {
    await bridge.portal.refundFrozenNotes(l1Recipient, amount, finalization.nullifiers, proof, finalization.signature, {
      waitForReceipt: true,
    });
  }

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new BridgeFactory(rollupSetup);
    bridgeA = await factory.deployBridge({ mintAmount: ALICE_DEPOSIT_AMOUNT_A });
    // Bridges B and C share bridge A's TEE signer — i.e. the same `(ethAddress, grumpkin pubkey)`
    // is registered on all three portals. The cross-bridge replay tests below still revert with
    // `UnregisteredTEE()` (the digest binds to `l2Bridge`, so A's signature recovers to a junk
    // address against B/C's digest), but sharing the TEE means the test isn't *trivially* gated by
    // bridge-specific TEE registration: if a future change ever weakened the digest binding, the
    // tests would observe the next layer of defence (the proof's `l2Bridge` binding) instead of
    // silently still hitting `UnregisteredTEE` for the wrong reason.
    bridgeB = await factory.deployBridge({
      mintAmount: ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B,
      signer: bridgeA.signer,
    });
    // Bridge C reuses bridge A's underlying ERC20 *and* TEE signer — same L1 token + same TEE,
    // distinct L2 contract / portal. No mint or deposit here; we only need C to exist and be
    // freezable for the cross-bridge replay test.
    bridgeC = await factory.deployBridge({ token: bridgeA.token, signer: bridgeA.signer });
    ({ accounts, aztecNode } = rollupSetup.context);
    [alice, bob] = accounts;

    logger.info('Alice deposits to bridge A and B');
    const depositA = await bridgeA.deposit(alice, ALICE_DEPOSIT_AMOUNT_A);
    const depositBAlice = await bridgeB.deposit(alice, ALICE_DEPOSIT_AMOUNT_B);

    logger.info('Bob deposits to bridge B');
    const depositBBob = await bridgeB.deposit(bob, BOB_DEPOSIT_AMOUNT_B);

    // Make the inbox messages consumable so the claims can be performed.
    await rollupSetup.makeInboxMessageConsumable(
      depositA.event!.messageKey,
      depositBAlice.event!.messageKey,
      depositBBob.event!.messageKey,
    );

    logger.info('Alice claims on bridge A and B');
    await bridgeA.claim(
      alice,
      ALICE_DEPOSIT_AMOUNT_A,
      depositA.messageSecret,
      depositA.event!.leafIndex,
      depositA.event!.messageKey,
    );
    await bridgeB.claim(
      alice,
      ALICE_DEPOSIT_AMOUNT_B,
      depositBAlice.messageSecret,
      depositBAlice.event!.leafIndex,
      depositBAlice.event!.messageKey,
    );

    logger.info('Bob claims on bridge B');
    const claimBBobReceipt = await bridgeB.claim(
      bob,
      BOB_DEPOSIT_AMOUNT_B,
      depositBBob.messageSecret,
      depositBBob.event!.leafIndex,
      depositBBob.event!.messageKey,
    );

    // Capture Alice's spendable note on bridge B *before* the transfer nullifies it, so the test
    // below can attempt to build an escape proof with the (now-nullified) original deposit note.
    const aliceNotesBeforeTransfer = await getFrozenNotesRefundCandidates(bridgeB.contract, alice);
    expect(aliceNotesBeforeTransfer).toHaveLength(1);
    aliceOriginalDepositOnBridgeB = aliceNotesBeforeTransfer[0];

    logger.info(`Alice transfers ${TRANSFER_AMOUNT} on bridge B to Bob`);
    await bridgeB.transfer(alice, bob, TRANSFER_AMOUNT);

    // Sanity-check L2 balances + L1 portal balances before freezing.
    expect(await bridgeA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT_A);
    expect(await bridgeA.getPrivateBalance(bob)).toBe(0n);
    expect(await bridgeB.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT);
    expect(await bridgeB.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT + BOB_DEPOSIT_AMOUNT_B);
    expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);
    expect(await bridgeB.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B);

    // Wait for the last setup tx to be proven so each test's `bridge.freeze()` captures an archive that
    // includes all of the deposits, claims, and the transfer above.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(claimBBobReceipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  describe('escape from bridge A', () => {
    // The proof + finalization built in this `beforeAll` (pre-freeze) is reused in the second test
    // (post-freeze) to demonstrate that the same artifacts that the L1 portal rejects when unfrozen
    // are accepted once the bridge is frozen against the same archive — see outer scope for the
    // declarations.
    beforeAll(async () => {
      // Build the proof + finalization against the rollup's *current* proven archive — exactly what
      // bridge A will end up freezing to in the second test. Because no `advanceToEpoch` happens between
      // tests, the proven state stays put, so the freeze captures the same archive and the same proof
      // verifies on L1.
      const provenCheckpointNumber = await rollupSetup.rollup.getProvenCheckpointNumber();
      const provenArchiveRoot = await rollupSetup.rollup.archiveAt(provenCheckpointNumber);
      const checkpointEndBlock = await rollupSetup.context.aztecNode.getBlockData({ archive: provenArchiveRoot });
      if (!checkpointEndBlock) {
        throw new Error(`No L2 block matches proven archive ${provenArchiveRoot}`);
      }
      await rollupSetup.ensureArchiveForBlock(checkpointEndBlock.header.getBlockNumber());
      frozenArchive = await resolveArchive(rollupSetup.context.aztecNode, provenArchiveRoot);

      const { proof, finalization } = await buildWithdrawalProof(bridgeA, alice, ALICE_L1_RECIPIENT, {
        archive: frozenArchive,
        expectedAmount: ALICE_DEPOSIT_AMOUNT_A,
      });
      aliceProofForBridgeA = proof;
      aliceFinalizationForBridgeA = finalization;
    });

    it(
      'Alice cannot refundFrozenNotes from bridge A before it is frozen',
      async () => {
        // Bridge A is unfrozen; the L1 portal must revert with `NotFrozen()` before any proof
        // verification happens.
        await expect(
          submitFrozenNotesRefund(
            bridgeA,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForBridgeA,
            aliceProofForBridgeA,
          ),
        ).rejects.toThrow(/NotFrozen/);

        // The portal still holds Alice's full deposit — the failed call did not move funds.
        expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);
      },
      TIMEOUT,
    );

    it(
      'Alice escapes 1 frozen note from bridge A by reusing the previous proof + signature',
      async () => {
        // Freeze bridge A. The freeze captures the rollup's current proven archive — which is the same
        // archive the previous test built its proof against (no `advanceToEpoch` has run since), so the
        // saved proof + signature are still valid for the freeze archive.
        const frozenArchiveRoot = await bridgeA.freeze();
        expect(frozenArchiveRoot).toEqual(frozenArchive.root);

        expect(await bridgeA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
        expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);

        logger.info('Re-submitting the same proof + signature now that bridge A is frozen');
        await submitFrozenNotesRefund(
          bridgeA,
          ALICE_L1_RECIPIENT,
          ALICE_DEPOSIT_AMOUNT_A,
          aliceFinalizationForBridgeA,
          aliceProofForBridgeA,
        );

        // Alice's L1 balance should be the full deposit.
        expect(await bridgeA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(ALICE_DEPOSIT_AMOUNT_A);
        // Bridge A's portal had only Alice's single deposit; after the escape it must be empty.
        expect(await bridgeA.getBridgeBalance()).toBe(0n);
      },
      TIMEOUT,
    );

    it(
      'Alice cannot replay the same proof + signature to withdraw again',
      async () => {
        // The previous test drained Alice's note from bridge A. The L1 portal records each spent
        // nullifier in `$isRefundNullifierSpent`, so a second submission with the same
        // `finalization` (whose `nullifiers[]` already match recorded entries) must revert with
        // `RefundNullifierAlreadySpent`. Independent of proof validity — the nullifier check
        // is what stops a double-claim.
        await expect(
          submitFrozenNotesRefund(
            bridgeA,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForBridgeA,
            aliceProofForBridgeA,
          ),
        ).rejects.toThrow(/RefundNullifierAlreadySpent/);

        // No funds moved.
        expect(await bridgeA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(ALICE_DEPOSIT_AMOUNT_A);
        expect(await bridgeA.getBridgeBalance()).toBe(0n);
      },
      TIMEOUT,
    );

    it(
      "TEE refuses to sign when the spend's masterNullifierHidingKey doesn't hash to the owner's npk_m_hash",
      async () => {
        // The owner address preimage commits to `npkMHash`. The TEE rederives `npk_m` from the
        // supplied `masterNullifierHidingKey`, hashes it, and rejects the spend if the result
        // doesn't match `publicKeys.npkMHash` — so an attacker can't substitute their own (or any
        // unrelated) master key while keeping the rest of the spend witness honest. The upstream
        // proof-build steps don't catch this: `getFrozenNotesRefundCandidates` simulates `withdraw`
        // under the real owner's PXE, and the tampered nullifier still admits a non-inclusion
        // witness because it's not in the tree. We exercise the TEE check by intercepting
        // `bridge.resolveSpendMetadata` and replacing `masterNullifierHidingKey` with a
        // freshly-random scalar; the rest of the metadata (owner preimage, signature, hints) stays
        // valid, so the earlier `validateOwnerPreimage` check passes and we land on the
        // npk_m_hash assertion.
        const tamperedResolver: SpendMetadataResolver = async nullified => {
          const original = await bridgeA.resolveSpendMetadata(nullified);
          return { ...original, masterNullifierHidingKey: GrumpkinScalar.random() };
        };

        await expect(
          buildWithdrawalProof(bridgeA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            resolveSpendMetadata: tamperedResolver,
          }),
        ).rejects.toThrow(/Master nullifier hiding key does not hash to the npk_m_hash/);
      },
      TIMEOUT,
    );

    it(
      "TEE refuses to sign when the spend's masterTaggingSecretKey doesn't derive a tpk_m that matches tpk_m_hash",
      async () => {
        // Second authorization factor: each spent note requires a Grumpkin-Schnorr signature under
        // the owner's master tagging public key (`tpk_m`). The client derives `tpkM` from the
        // supplied `masterTaggingSecretKey` and threads it through to the TEE; tampering that
        // scalar yields a `tpkM` that no longer hashes to `publicKeys.tpkMHash`, so the TEE's
        // matching constraint rejects the refund before the signature verification step. A leak of
        // `nhk_m` alone is not enough to escape a note — the prover must additionally hold
        // `tsk_m`.
        const tamperedResolver: SpendMetadataResolver = async nullified => {
          const original = await bridgeA.resolveSpendMetadata(nullified);
          return { ...original, masterTaggingSecretKey: GrumpkinScalar.random() };
        };

        await expect(
          buildWithdrawalProof(bridgeA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            resolveSpendMetadata: tamperedResolver,
          }),
        ).rejects.toThrow(/tpk_m for .* does not hash to its address-bound tpk_m_hash/);
      },
      TIMEOUT,
    );
  });

  describe('escape from bridge B', () => {
    beforeAll(async () => {
      // Freeze bridge B.
      logger.info(`Freezing TEEPortal at ${bridgeB.portal.address}`);
      const frozenArchiveRoot = await bridgeB.freeze();

      // The archive should match the one bridge A froze to in the previous test.
      expect(frozenArchiveRoot).toEqual(frozenArchive.root);
    });

    it(
      "Alice cannot use bridge A's proof + signature to withdraw from bridge B",
      async () => {
        // The refund TEE signature binds to the bridge via `l2Bridge` in the digest's public
        // inputs. Bridge B's portal reconstructs the digest from its own `$l2Bridge` (= B's L2
        // contract), so even though A and B share the same TEE keys, A's signature recovers to a
        // junk address against B's digest — and the portal reverts with `UnregisteredTEE()` before
        // reaching the proof check. (The TEE itself never signs without checking the spends, which
        // is what makes this the right outcome: an honest TEE bound to bridge B would refuse to
        // sign A's nullifiers, and an attacker can't move A's signature across bridges either.)
        const portalBalanceBefore = await bridgeB.getBridgeBalance();
        const aliceL1BalanceBefore = await bridgeB.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(
            bridgeB,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForBridgeA,
            aliceProofForBridgeA,
          ),
        ).rejects.toThrow(/UnregisteredTEE/);

        // No funds moved.
        expect(await bridgeB.getBridgeBalance()).toBe(portalBalanceBefore);
        expect(await bridgeB.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(aliceL1BalanceBefore);
      },
      TIMEOUT,
    );

    it("Alice's original full deposit on bridge B is no longer spendable after the transfer", async () => {
      // Alice's original `ALICE_DEPOSIT_AMOUNT_B` note on bridge B was nullified by the 600 transfer
      // to Bob in beforeAll; her only remaining bridge-B note is the change worth
      // `ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT`. `getFrozenNotesRefundCandidates` is the only path the escape
      // flow has to pick notes (the contract enforces spendability inside the `withdraw` simulation),
      // so anything that's been nullified is structurally absent from the result — there's no API
      // to ask for it.
      const frozenNotesRefundCandidates = await getFrozenNotesRefundCandidates(bridgeB.contract, alice);
      expect(frozenNotesRefundCandidates).toHaveLength(1);
      expect(frozenNotesRefundCandidates[0].amount.toBigInt()).toBe(ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT);

      // A test harness that bypasses `getFrozenNotesRefundCandidates` and feeds the original (nullified) deposit
      // note straight into `buildFrozenNotesRefundProof` must still fail: the transfer wrote that note's
      // nullifier into the L2 nullifier tree, so `aztecNode.getLowNullifierMembershipWitness` can't
      // produce a non-membership witness for it.
      await expect(
        buildWithdrawalProof(bridgeB, alice, ALICE_L1_RECIPIENT, { notes: [aliceOriginalDepositOnBridgeB] }),
      ).rejects.toThrow(/Could not compute low-nullifier witness.*Cannot prove nullifier non-inclusion/);
    });

    it(
      'Bob escapes 2 frozen notes from bridge B (his own deposit + transfer from Alice)',
      async () => {
        expect(await bridgeB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await bridgeB.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B);

        // Snapshot Bob's spendable notes so we can verify the per-note L1 withdrawn state once
        // the escape lands. The frozen-notes path doesn't nullify on L2, so `getFrozenNotesRefundCandidates`
        // would still return them after the escape too — the snapshot just keeps the comparison
        // tidy and lets us assert the pre-escape state up front.
        const bobNotes = await getFrozenNotesRefundCandidates(bridgeB.contract, bob);
        expect(bobNotes).toHaveLength(2);
        for (const note of bobNotes) {
          expect(
            await isFrozenNoteWithdrawn(bridgeB.portal, {
              contract: bridgeB.contract.address,
              note,
              resolveSpendMetadata: bridgeB.resolveSpendMetadata,
            }),
          ).toBe(false);
        }

        // Default `notes` is all of Bob's spendable notes — both his deposit (300) and the 600
        // transfer from Alice — for a total of 900.
        const amount = TRANSFER_AMOUNT + BOB_DEPOSIT_AMOUNT_B;
        const { proof, finalization } = await buildWithdrawalProof(bridgeB, bob, BOB_L1_RECIPIENT, {
          notes: bobNotes,
          expectedAmount: amount,
        });
        expect(finalization.nullifiers.length).toBe(2);

        // Stash the proof for the verifier-rejection test below.
        bobProofForBridgeB = proof;

        logger.info('Submitting TEEPortal.refundFrozenNotes with real proof + verifier');
        await submitFrozenNotesRefund(bridgeB, BOB_L1_RECIPIENT, amount, finalization, proof);

        expect(await bridgeB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(amount);
        // The remaining balance after Bob's escape is total deposit - withdraw amount.
        expect(await bridgeB.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B - amount);

        // Each of Bob's spent notes should now be flagged as withdrawn on L1.
        for (const note of bobNotes) {
          expect(
            await isFrozenNoteWithdrawn(bridgeB.portal, {
              contract: bridgeB.contract.address,
              note,
              resolveSpendMetadata: bridgeB.resolveSpendMetadata,
            }),
          ).toBe(true);
        }
      },
      TIMEOUT,
    );

    it(
      'Bob cannot withdraw a frozen note after he has already escaped his entire balance',
      async () => {
        // The previous test recorded each of Bob's nullifiers in the L1 portal's `$isWithdrawalSpent`
        // map. Because refund withdrawals only nullify notes on the L1 side (the L2 nullifier
        // tree is untouched), the L2 `withdraw` simulation still reports those notes as spendable —
        // so a fresh, valid Noir proof can be built for any subset of them. The replay must be
        // caught downstream, by the portal's per-nullifier dedup check at submission time.
        const portalBalanceBefore = await bridgeB.getBridgeBalance();
        const bobL1BalanceBefore = await bridgeB.getPublicTokenBalance(BOB_L1_RECIPIENT);

        // Build a fresh proof for just one of Bob's already-spent notes (the deposit). Both notes'
        // nullifiers are in `$isWithdrawalSpent`, so any subset triggers the same rejection. We pick
        // the specific note to spend by enumerating with `getFrozenNotesRefundCandidates` and filtering — the
        // contract walks notes greedily inside `_subtract_balance`, so without a subset override the
        // proof would cover both notes and the test wouldn't be exercising the per-note replay path.
        const frozenNotesRefundCandidates = await getFrozenNotesRefundCandidates(bridgeB.contract, bob);
        const depositNote = frozenNotesRefundCandidates.find(n => n.amount.toBigInt() === BOB_DEPOSIT_AMOUNT_B);
        if (!depositNote) {
          throw new Error(
            `Could not locate Bob's ${BOB_DEPOSIT_AMOUNT_B} deposit note among ${frozenNotesRefundCandidates.length}`,
          );
        }
        const { proof, finalization } = await buildWithdrawalProof(bridgeB, bob, BOB_L1_RECIPIENT, {
          notes: [depositNote],
          expectedAmount: BOB_DEPOSIT_AMOUNT_B,
        });
        expect(finalization.nullifiers.length).toBe(1);

        await expect(
          submitFrozenNotesRefund(bridgeB, BOB_L1_RECIPIENT, BOB_DEPOSIT_AMOUNT_B, finalization, proof),
        ).rejects.toThrow(/RefundNullifierAlreadySpent/);

        // No funds moved.
        expect(await bridgeB.getBridgeBalance()).toBe(portalBalanceBefore);
        expect(await bridgeB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobL1BalanceBefore);
      },
      TIMEOUT,
    );

    it(
      'HonkVerifier rejects when a finalization is paired with the wrong proof',
      async () => {
        // Every other negative test in this file reverts at `UnregisteredTEE` (digest binding) or
        // earlier — verifier rejection is only reachable when the signature *does* recover to a
        // registered TEE but the proof bytes don't match the public inputs the contract
        // reconstructs. We trigger it by building a real bridge-B finalization for Alice's
        // remaining 1900 change note (signature is over (l2Bridge=B, archive=B's freeze, A's
        // amount/recipient/nullifiers), so the contract's reconstructed digest matches and TEE
        // recovery succeeds), then submitting it with Bob's proof bytes. Bob's proof commits to
        // his own (amount, recipient, nullifiers).
        //
        // The portal calls the verifier as `require(VERIFIER.verify(_proof, publicInputs), ...)`.
        // For a clean public-inputs mismatch the verifier reverts internally with `SumcheckFailed()`
        // (selector `0x9fc3a218`) instead of returning false, so that error bubbles up through the
        // require rather than the portal's `InvalidFrozenNotesRefundProof()` wrapper. The selector isn't
        // on TEEPortal's ABI, so viem surfaces it as raw bytes — match either form.
        const aliceAmount = ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT;
        const { finalization } = await buildWithdrawalProof(bridgeB, alice, ALICE_L1_RECIPIENT, {
          expectedAmount: aliceAmount,
        });

        const portalBalanceBefore = await bridgeB.getBridgeBalance();
        const aliceL1BalanceBefore = await bridgeB.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(bridgeB, ALICE_L1_RECIPIENT, aliceAmount, finalization, bobProofForBridgeB),
        ).rejects.toThrow(/SumcheckFailed|0x9fc3a218|InvalidFrozenNotesRefundProof/);

        // The revert rolled back the per-nullifier `$isRefundNullifierSpent` writes — no funds
        // moved, and Alice's note remains escapable in principle.
        expect(await bridgeB.getBridgeBalance()).toBe(portalBalanceBefore);
        expect(await bridgeB.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(aliceL1BalanceBefore);
      },
      TIMEOUT,
    );
  });

  describe('escape from bridge C (shared underlying token as bridge A)', () => {
    it(
      "Alice cannot use bridge A's proof + signature to withdraw from bridge C",
      async () => {
        // Bridge C reuses bridge A's underlying ERC20 (same L1 token contract) and bridge A's TEE
        // keys (see outer `beforeAll`), so the only thing distinguishing A from C is the L2 bridge
        // address. Even with identical token + identical TEE, A's signature binds to A's `l2Bridge`
        // in the digest, so C's portal recovers a junk address from the digest it reconstructs and
        // reverts with `UnregisteredTEE()` — same as the bridge-B replay test above.
        await bridgeC.freeze();

        const portalBalanceBefore = await bridgeC.getBridgeBalance();
        const aliceL1BalanceBefore = await bridgeC.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(
            bridgeC,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForBridgeA,
            aliceProofForBridgeA,
          ),
        ).rejects.toThrow(/UnregisteredTEE/);

        // No funds moved on bridge C — and Alice's L1 balance on the shared token is unchanged.
        expect(await bridgeC.getBridgeBalance()).toBe(portalBalanceBefore);
        expect(await bridgeC.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(aliceL1BalanceBefore);
      },
      TIMEOUT,
    );

    it(
      "Bridge C's TEE refuses to sign a finalization for Alice's bridge-A notes",
      async () => {
        // Complement to the L1 portal binding above: even with bridge A's notes + bridge A's
        // (correct) note-hash and low-nullifier witnesses in hand, asking *bridge C's* TEE to
        // produce the finalization signature must fail. The TEE silos every note hash with
        // `this.bridgeContext.l2Bridge` (= C's L2 contract); Alice's notes were created on bridge A
        // and therefore A-siloed in the creation tx's note hashes, so C's siloed recomputation
        // doesn't match any unique note hash in those creation effects — `validateSpends` throws
        // `Unique note hash not found for siloed note hash ...` before any digest is signed. This
        // is the spend-validation defence: an honest TEE can't be coerced into endorsing
        // cross-bridge spends, so the cross-bridge-replay attack can't even produce a valid
        // signature in the first place (independent of the L1 portal-side `UnregisteredTEE` check).
        await expect(
          buildWithdrawalProof(bridgeA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            signer: bridgeC.signer,
          }),
        ).rejects.toThrow(/Unique note hash not found/);
      },
      TIMEOUT,
    );
  });
});
