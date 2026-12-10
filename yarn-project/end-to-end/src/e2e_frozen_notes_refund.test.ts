// This test is monstrous as it works with multiple portals but I am not sure testing multiple portals is even
// necessary here. TODO: Reconsider this and de-slopify.
//
// Multi-portal refund test that exercises the *real* `FrozenNotesRefundVerifier.sol::HonkVerifier`
// (regenerated from the refund circuit's vk) end-to-end. The shared setup deploys two independent
// portals (A, B), funds Alice on A, funds Alice on B then transfers all of it to Bob, and funds Bob on B.
// Each test then freezes one portal, builds a real Noir proof against its frozen archive, and submits
// `refundFrozenNotes` on the corresponding L1 portal.
//
// The live node only builds the chain. Once the setup is proven, the suite captures a snapshot of it through the
// production path — the node's JSON-RPC plus the L1 Inbox and Outbox — and serves it over HTTP; every chain read
// the refund flows below perform (note discovery, archive resolution, witnesses) is answered by that snapshot.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';

import { StubPasskeySigner } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import { buildFrozenNotesRefundProof, getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import { signMigrationOf } from '@oxide/oxide-client/sign_migration.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import type { RefundOwner } from '@oxide/oxide-lib/migration_signature.js';
import { MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type { FrozenNotesRefundFinalizationOutput, TeeSigner } from '@oxide/oxide-lib/types.js';
import { captureSnapshot } from '@oxide/snapshot-service/capture.js';
import { createCaptureSources } from '@oxide/snapshot-service/capture_sources.js';
import { SnapshotReader } from '@oxide/snapshot-service/snapshot_reader.js';
import { type SnapshotServer, startSnapshotServer } from '@oxide/snapshot-service/snapshot_server.js';
import { type SnapshotService, createSnapshotClient } from '@oxide/snapshot-service/snapshot_service.js';

import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { startAztecNodeRpcServer, stopAztecNodeRpcServer } from './test_utils/aztec_node_rpc.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory, TX_AMOUNT_CAP } from './test_utils/portal/portal_factory.js';
import { selfExecutorCall } from './test_utils/portal/self_executor.js';
import { type PortalTestRollup, createPortalTestRollup } from './test_utils/rollup/light_rollup_setup.js';

// The suite beforeAll deploys three fully-registered portals; under the 4s interval-mined L1 that
// alone takes ~10 minutes, so this suite runs on a doubled budget.
const TIMEOUT = 1_200_000;

const ALICE_DEPOSIT_AMOUNT_A = 1000n;
const ALICE_DEPOSIT_AMOUNT_B = 2500n;
const TRANSFER_AMOUNT = 600n;
const BOB_DEPOSIT_AMOUNT_B = 300n;

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL_DEPOSIT_AMOUNT = 700n;
const CAROL_TRANSFER_AMOUNT = 200n;
const CAROL_L1_RECIPIENT = EthAddress.fromString(`0x${'ca201'.padStart(40, '0')}`);

// Two in-cap notes summing to just over the per-tx cap, for the over-cap discovery describe.
const FIRST_NOTE = TX_AMOUNT_CAP - 1n;
const SECOND_NOTE = TX_AMOUNT_CAP - 10n;
const OVER_CAP = FIRST_NOTE + SECOND_NOTE;
// A full batch: as many notes as one frozen-notes proof holds, each with a distinct non-zero amount.
const FULL_BATCH_NOTE_AMOUNTS = Array.from({ length: MAX_FROZEN_NOTES_PER_REFUND }, (_, i) => 100n + BigInt(i));
const FULL_BATCH_TOTAL = FULL_BATCH_NOTE_AMOUNTS.reduce((sum, amount) => sum + amount, 0n);
const FULL_BATCH_L1_RECIPIENT = EthAddress.fromString(`0x${'f011'.padStart(40, '0')}`);

describe('e2e_frozen_notes_refund', () => {
  let rollupSetup: PortalTestRollup;
  let factory: PortalFactory;
  let portalA: Portal;
  let portalB: Portal;
  let portalC: Portal;
  // Holds a note of Carol, whose account commits a passkey set of two passkeys.
  let portalD: Portal;
  let aztecNode: AztecNode;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;
  let frozenArchive: ArchiveRef;
  // Alice's portal-A refund artifacts are built in the inner describe's `beforeAll` and used in
  // both the inner tests AND the cross-portal replay test that runs at the outer level after
  // portal B is frozen — so they live at the outer scope.
  let aliceProofForPortalA: Buffer;
  let aliceFinalizationForPortalA: FrozenNotesRefundFinalizationOutput;
  // Alice's refundable portal-A notes, snapshotted before her refund drains them on L1.
  let aliceNotesOnPortalA: NullificationEffectData[];
  // Bob's portal-B proof is saved out of his refund test so a later test can submit it paired with
  // an unrelated finalization to exercise the verifier rejection path in isolation.
  let bobProofForPortalB: Buffer;
  // Captured right before Alice's transfer to Bob so the test below can try to refund with a note
  // whose nullifier has since been written into the L2 nullifier tree by the transfer.
  let aliceOriginalDepositOnPortalB: NullificationEffectData;
  // Bob's spendable notes on portal B, snapshotted before his refund.
  let bobNotesOnPortalB: NullificationEffectData[];
  // Deployed and funded in the outer beforeAll with the rest of the chain state, frozen and read in the over-cap
  // discovery describe below.
  let overCapPortal: Portal;
  // Holds a full batch of Alice's notes, materialized in the outer beforeAll and refunded in one proof below.
  let fullBatchPortal: Portal;
  // Every chain read of the refund flows goes through this client, served from a capture of the chain — the tests
  // double as proof that a snapshot can drive a real recovery.
  let snapshot: SnapshotService;
  let snapshotReader: SnapshotReader;
  let snapshotServer: SnapshotServer;
  let snapshotDataDir: string;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** Build a frozen-notes refund proof + finalization through `oxide-client`. Resolves the
   *  archive (default: portal's freeze archive), notes (default: all of `owner`'s spendable
   *  notes) and the owner's passkey handle (default: the funded account at `owner`) before
   *  delegating to `buildFrozenNotesRefundProof`. */
  async function buildWithdrawalProof(
    portal: Portal,
    owner: AztecAddress,
    l1Recipient: EthAddress,
    opts: {
      archive?: ArchiveRef;
      notes?: NullificationEffectData[];
      signer?: TeeSigner;
      resolveSpendMetadata?: SpendMetadataResolver;
      ownerAccount?: RefundOwner;
      expectedAmount?: bigint;
    } = {},
  ): Promise<{ proof: Buffer; finalization: FrozenNotesRefundFinalizationOutput }> {
    const archive = opts.archive ?? (await resolveArchive(snapshot, await portal.getFrozenArchiveRoot()));
    const resolveSpendMetadata = opts.resolveSpendMetadata ?? portal.resolveSpendMetadata;
    const notes =
      opts.notes ??
      (await getRefundableFrozenNotes(portal.portal, portal.contract, snapshot, owner, resolveSpendMetadata, archive));
    const amount = notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
    if (opts.expectedAmount !== undefined && opts.expectedAmount !== amount) {
      throw new Error(`Expected refund amount ${opts.expectedAmount}, but spent notes sum to ${amount}`);
    }
    const executorCall = selfExecutorCall(l1Recipient);
    const ownerAccount = opts.ownerAccount ?? rollupSetup.passkeyAccount(owner);
    return buildFrozenNotesRefundProof(portal.portal, {
      chain: snapshot,
      signer: opts.signer ?? portal.signer,
      archive,
      executor: executorCall.executor,
      userPayloadHash: getUserPayloadHash(executorCall.userPayload),
      notes,
      resolveSpendMetadata,
      owner: ownerAccount,
      migrationSignature: await signMigrationOf(ownerAccount, executorCall),
    });
  }

  /** Submit a pre-built `(finalization, proof)` pair via the portal directly. Used by tests
   *  that check artifact-reuse semantics (pre-freeze rejection, post-freeze acceptance, cross-
   *  portal replay, mismatched proof, etc.) where `portal.refundFrozenNotes` — which builds a
   *  fresh proof each call — wouldn't give the right semantics. */
  async function submitFrozenNotesRefund(
    portal: Portal,
    l1Recipient: EthAddress,
    amount: bigint,
    finalization: FrozenNotesRefundFinalizationOutput,
    proof: Buffer,
  ): Promise<void> {
    const { receipt } = await portal.portal.refundFrozenNotes(
      await portal.executorCallTo(l1Recipient),
      amount,
      finalization.nullifiers,
      proof,
      finalization.signature,
      { waitForReceipt: true },
    );
    logger.info(
      `[refund-gas] refundFrozenNotes (${finalization.nullifiers.length} nullifiers): real refund tx gasUsed=${receipt?.gasUsed}`,
    );
  }

  // Materialize a settled note for `recipient`: deposit to `sender`, then transfer to `recipient` (the transfer
  // spends the deposit and mints a fresh note). Each transfer stays within the per-tx cap.
  async function materializeNote(portal: Portal, sender: AztecAddress, recipient: AztecAddress, amount: bigint) {
    await portal.depositAndStore(sender, amount);
    return await portal.transfer(sender, recipient, amount);
  }

  beforeAll(async () => {
    rollupSetup = await createPortalTestRollup({ accounts: { amount: 3 } });
    factory = new PortalFactory(rollupSetup);
    portalA = await factory.deployPortal({ mintAmount: ALICE_DEPOSIT_AMOUNT_A });
    // Portals B and C share portal A's TEE signer — i.e. the same `(ethAddress, grumpkin pubkey)`
    // is registered on all three portals. The cross-portal replay tests below still revert with
    // `UnregisteredTEE()` (the digest binds to `l2Token`, so A's signature recovers to a junk
    // address against B/C's digest), but sharing the TEE means the test isn't *trivially* gated by
    // portal-specific TEE registration: if a future change ever weakened the digest binding, the
    // tests would observe the next layer of defence (the proof's `l2Token` binding) instead of
    // silently still hitting `UnregisteredTEE` for the wrong reason.
    portalB = await factory.deployPortal({
      mintAmount: ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B,
      signer: portalA.signer,
    });
    // Portal C reuses portal A's underlying ERC20 *and* TEE signer — same L1 token + same TEE,
    // distinct L2 contract / portal. No mint or deposit here; we only need C to exist and be
    // freezable for the cross-portal replay test.
    // Shares portalA's token to test cross-portal proof binding.
    portalC = await factory.deployPortal({
      token: portalA.token,
      signer: portalA.signer,
    });
    portalD = await factory.deployPortal({ mintAmount: CAROL_DEPOSIT_AMOUNT });
    ({ accounts, aztecNode } = rollupSetup.context);
    [alice, bob, carol] = accounts;

    // To get the notes we deposit to one party and then we transfer to another (the transfer spends the deposit)
    logger.info("Deposits (each routed through the future note owner's counterparty)");
    const aliceNoteDepositA = await portalA.depositFor(bob, ALICE_DEPOSIT_AMOUNT_A);
    const bobNoteDepositB = await portalB.depositFor(alice, BOB_DEPOSIT_AMOUNT_B);
    const aliceNoteDepositB = await portalB.depositFor(bob, ALICE_DEPOSIT_AMOUNT_B);

    // Make the inbox messages consumable so the forwarding transfers can spend the deposits.
    await rollupSetup.makeInboxMessageConsumable(
      aliceNoteDepositA.messageKey,
      bobNoteDepositB.messageKey,
      aliceNoteDepositB.messageKey,
    );

    logger.info('Materializing the portal A note for Alice');
    await portalA.store(aliceNoteDepositA);
    await portalA.transfer(bob, alice, ALICE_DEPOSIT_AMOUNT_A);

    logger.info('Materializing the portal B note for Bob');
    await portalB.store(bobNoteDepositB);
    await portalB.transfer(alice, bob, BOB_DEPOSIT_AMOUNT_B);

    logger.info('Materializing the portal B note for Alice');
    await portalB.store(aliceNoteDepositB);
    const aliceMaterializeReceiptB = await portalB.transfer(bob, alice, ALICE_DEPOSIT_AMOUNT_B);

    // Capture Alice's original portal-B deposit note against a proven archive that predates the
    // transfer below: the note is present and unspent there, so discovery returns it. The transfer then
    // nullifies it, so it is spent-before-freeze relative to portal B's actual freeze archive — exactly
    // the note the negative test below needs.
    await rollupSetup.waitForReceiptProven(aliceMaterializeReceiptB);
    const preTransferArchive = await resolveArchive(
      aztecNode,
      await rollupSetup.rollup.archiveAt(await rollupSetup.rollup.getProvenCheckpointNumber()),
    );
    const aliceNotesBeforeTransfer = await getRefundableFrozenNotes(
      portalB.portal,
      portalB.contract,
      aztecNode,
      alice,
      portalB.resolveSpendMetadata,
      preTransferArchive,
    );
    expect(aliceNotesBeforeTransfer).toHaveLength(1);
    aliceOriginalDepositOnPortalB = aliceNotesBeforeTransfer[0];

    logger.info(`Alice transfers ${TRANSFER_AMOUNT} on portal B to Bob`);
    await portalB.transfer(alice, bob, TRANSFER_AMOUNT);

    // The over-cap discovery describe's chain state is built here with the rest, so the snapshot captured below
    // covers every note any test reads.
    logger.info('Materializing the portal D note for Carol');
    await materializeNote(portalD, bob, carol, CAROL_DEPOSIT_AMOUNT);
    // Carol's own transaction runs her account contract against her passkey set.
    await portalD.transfer(carol, bob, CAROL_TRANSFER_AMOUNT);

    logger.info(`Materializing a full batch of ${MAX_FROZEN_NOTES_PER_REFUND} notes for Alice`);
    fullBatchPortal = await factory.deployPortal({ mintAmount: FULL_BATCH_TOTAL });
    // One deposit to Bob, then one transfer per note: each transfer mints one note for Alice. The account entrypoint
    // takes at most `APP_MAX_CALLS` calls and the send adds `publish_da`, so a tx holds one transfer fewer. Each tx
    // squashes Bob's intermediate change notes.
    await fullBatchPortal.depositAndStore(bob, FULL_BATCH_TOTAL);
    const transfersPerTx = APP_MAX_CALLS - 1;
    for (let i = 0; i < FULL_BATCH_NOTE_AMOUNTS.length; i += transfersPerTx) {
      for (const amount of FULL_BATCH_NOTE_AMOUNTS.slice(i, i + transfersPerTx)) {
        fullBatchPortal.transferOps(bob, alice, amount);
      }
      await fullBatchPortal.submit(bob);
    }

    logger.info('Materializing the over-cap portal notes');
    overCapPortal = await factory.deployPortal({ mintAmount: OVER_CAP });
    let lastSetupReceipt;
    for (const amount of [FIRST_NOTE, SECOND_NOTE]) {
      lastSetupReceipt = await materializeNote(overCapPortal, bob, alice, amount);
    }

    // Sanity-check L2 balances + L1 portal balances before freezing.
    expect(await portalA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT_A);
    expect(await portalA.getPrivateBalance(bob)).toBe(0n);
    expect(await portalB.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT);
    expect(await portalB.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT + BOB_DEPOSIT_AMOUNT_B);
    expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);
    expect(await portalB.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B);
    expect(await overCapPortal.getPrivateBalance(alice)).toBe(OVER_CAP);
    expect(await portalD.getPrivateBalance(carol)).toBe(CAROL_DEPOSIT_AMOUNT - CAROL_TRANSFER_AMOUNT);
    expect(await fullBatchPortal.getPrivateBalance(alice)).toBe(FULL_BATCH_TOTAL);

    // Wait for the last setup tx to be proven so each test's `portal.freeze()` captures an archive that
    // includes all of the deposits, the materializing transfers, and the transfers above — the same archive the
    // snapshot below pins itself at.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(lastSetupReceipt!);

    // Capture the chain through the production path and serve it; from here on, every chain read the refund flows
    // perform is answered by the snapshot. The node's RPC goes away before anything is served.
    const nodeRpc = await startAztecNodeRpcServer(rollupSetup);
    snapshotDataDir = await mkdtemp(join(tmpdir(), 'e2e-snapshot-'));
    try {
      logger.info(`Capturing a snapshot of the chain into ${snapshotDataDir}`);
      const sources = await createCaptureSources(nodeRpc.url, rollupSetup.context.config.l1RpcUrls[0]);
      await captureSnapshot(sources, { dataDir: snapshotDataDir, logger });
    } finally {
      await stopAztecNodeRpcServer(nodeRpc);
    }
    snapshotReader = await SnapshotReader.open({ dataDir: snapshotDataDir, logger });
    snapshotServer = await startSnapshotServer(snapshotReader);
    snapshot = createSnapshotClient(snapshotServer.url);
  }, TIMEOUT);

  afterAll(async () => {
    await snapshotServer?.stop();
    await snapshotReader?.close();
    if (snapshotDataDir) {
      await rm(snapshotDataDir, { recursive: true, force: true });
    }
    await rollupSetup.teardown();
  });

  describe('refund from portal A', () => {
    // The proof + finalization built in this `beforeAll` (pre-freeze) is reused in the second test
    // (post-freeze) to demonstrate that the same artifacts that the L1 portal rejects when unfrozen
    // are accepted once the portal is frozen against the same archive — see outer scope for the
    // declarations.
    beforeAll(async () => {
      // Build the proof + finalization against the rollup's *current* proven archive — exactly what
      // portal A will end up freezing to in the second test. Because no `advanceToEpoch` happens between
      // tests, the proven state stays put, so the freeze captures the same archive and the same proof
      // verifies on L1.
      const provenCheckpointNumber = await rollupSetup.rollup.getProvenCheckpointNumber();
      const provenArchiveRoot = await rollupSetup.rollup.archiveAt(provenCheckpointNumber);
      frozenArchive = await resolveArchive(snapshot, provenArchiveRoot);

      // Snapshot Alice's refundable notes before any refund drains them on L1; the negative tests
      // below run after the refund and would otherwise see an empty candidate set. Portal A isn't
      // frozen yet, so discovery runs against the archive it will freeze to.
      aliceNotesOnPortalA = await getRefundableFrozenNotes(
        portalA.portal,
        portalA.contract,
        snapshot,
        alice,
        portalA.resolveSpendMetadata,
        frozenArchive,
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
        // Portal A is unfrozen; the L1 portal must revert with `NotFrozen()` before any proof
        // verification happens.
        await expect(
          submitFrozenNotesRefund(
            portalA,
            ALICE_L1_RECIPIENT,
            ALICE_DEPOSIT_AMOUNT_A,
            aliceFinalizationForPortalA,
            aliceProofForPortalA,
          ),
        ).rejects.toThrow(/NotFrozen/);

        // The portal still holds Alice's full deposit — the failed call did not move funds.
        expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_A);
      },
      TIMEOUT,
    );

    it(
      'Alice refunds 1 frozen note from portal A by reusing the previous proof + signature',
      async () => {
        // Freeze portal A. The freeze captures the rollup's current proven archive — which is the same
        // archive the previous test built its proof against (no `advanceToEpoch` has run since), so the
        // saved proof + signature are still valid for the freeze archive.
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

        // Alice's L1 balance should be the full deposit.
        expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(ALICE_DEPOSIT_AMOUNT_A);
        // Portal A's portal had only Alice's single deposit; after the refund it must be empty.
        expect(await portalA.getPortalBalance()).toBe(0n);
      },
      TIMEOUT,
    );

    it(
      'Alice cannot replay the same proof + signature to withdraw again',
      async () => {
        // The previous test drained Alice's note from portal A. The L1 portal records each spent
        // nullifier in `$isRefundNullifierSpent`, so a second submission with the same
        // `finalization` (whose `nullifiers[]` already match recorded entries) must revert with
        // `RefundNullifierAlreadySpent`. Independent of proof validity — the nullifier check
        // is what stops a double-spend.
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
        // The owner address preimage commits to `npkMHash`. The TEE rederives `npk_m` from the
        // supplied `masterNullifierHidingKey`, hashes it, and rejects the spend if the result
        // doesn't match `publicKeys.npkMHash` — so an attacker can't substitute their own (or any
        // unrelated) master key while keeping the rest of the spend witness honest. The upstream
        // proof-build steps don't catch this: `getFrozenNotesRefundCandidates` simulates `withdraw`
        // under the real owner's PXE, and the tampered nullifier still admits a non-inclusion
        // witness because it's not in the tree. We exercise the TEE check by intercepting
        // `portal.resolveSpendMetadata` and replacing `masterNullifierHidingKey` with a
        // freshly-random scalar; the rest of the metadata (owner preimage, signature, hints) stays
        // valid, so the earlier `validateOwnerPreimage` check passes and we land on the
        // npk_m_hash assertion.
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
      "refund is refused when it is authorized with a passkey the owner's address does not commit to",
      async () => {
        // A leak of `nhk_m` alone does not escape a note: the prover must also hold a passkey of the owner's set. The
        // refund builder rejects a foreign passkey before the TEE and the circuit, which make the same check.
        const tamperedOwner: RefundOwner = {
          ...rollupSetup.passkeyAccount(alice),
          signer: {
            kind: 'passkey',
            passkeySigner: StubPasskeySigner.random(),
            passkeySet: rollupSetup.fundedAccount(alice).passkeySet,
          },
        };

        await expect(
          buildWithdrawalProof(portalA, alice, ALICE_L1_RECIPIENT, {
            archive: frozenArchive,
            notes: aliceNotesOnPortalA,
            ownerAccount: tamperedOwner,
          }),
        ).rejects.toThrow("the signing passkey is not in the account's passkey set");
      },
      TIMEOUT,
    );
  });

  describe('refund by a passkey of a passkey set', () => {
    it(
      'Carol refunds her portal D note with her second passkey',
      async () => {
        // Carol's address commits a set of two passkeys. A migration signature by the second one, with the slots of the
        // set, authorizes the refund in the TEE and in the circuit.
        await portalD.freeze();
        const carolAccount = rollupSetup.fundedAccount(carol);
        const secondPasskeyOwner: RefundOwner = {
          ...carolAccount.account,
          signer: { kind: 'passkey', passkeySigner: carolAccount.signers[1], passkeySet: carolAccount.passkeySet },
        };
        const refundAmount = CAROL_DEPOSIT_AMOUNT - CAROL_TRANSFER_AMOUNT;

        const { proof, finalization } = await buildWithdrawalProof(portalD, carol, CAROL_L1_RECIPIENT, {
          ownerAccount: secondPasskeyOwner,
          expectedAmount: refundAmount,
        });
        await submitFrozenNotesRefund(portalD, CAROL_L1_RECIPIENT, refundAmount, finalization, proof);

        expect(await portalD.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(refundAmount);
      },
      TIMEOUT,
    );
  });

  describe('refund from portal B', () => {
    beforeAll(async () => {
      // Freeze portal B.
      logger.info(`Freezing OxidePortal at ${portalB.portal.address}`);
      const frozenArchiveRoot = await portalB.freeze();

      // The archive should match the one portal A froze to in the previous test.
      expect(frozenArchiveRoot).toEqual(frozenArchive.root);
    });

    it(
      "Alice cannot use portal A's proof + signature to withdraw from portal B",
      async () => {
        // The refund TEE signature binds to the portal via `l2Token` in the digest's public
        // inputs. Portal B's portal reconstructs the digest from its own `L2_TOKEN` (= B's L2
        // contract), so even though A and B share the same TEE keys, A's signature recovers to a
        // junk address against B's digest — and the portal reverts with `UnregisteredTEE()` before
        // reaching the proof check. (The TEE itself never signs without checking the spends, which
        // is what makes this the right outcome: an honest TEE bound to portal B would refuse to
        // sign A's nullifiers, and an attacker can't move A's signature across portals either.)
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
      // Alice's original `ALICE_DEPOSIT_AMOUNT_B` note on portal B was nullified by the 600 transfer
      // to Bob in beforeAll; her only remaining portal-B note is the change worth
      // `ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT`. The transfer was proven before freeze, so the original
      // deposit note's nullifier sits in the frozen archive; discovery enumerates it but drops it as spent.
      const frozenNotesRefundCandidates = await getRefundableFrozenNotes(
        portalB.portal,
        portalB.contract,
        snapshot,
        alice,
        portalB.resolveSpendMetadata,
      );
      expect(frozenNotesRefundCandidates).toHaveLength(1);
      expect(frozenNotesRefundCandidates[0].amount.toBigInt()).toBe(ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT);

      // A test harness that bypasses `getRefundableFrozenNotes` and feeds the original (nullified) deposit
      // note straight into `buildFrozenNotesRefundProof` must still fail: the transfer wrote that note's
      // nullifier into the L2 nullifier tree, so the snapshot's `getLowNullifierMembershipWitness` can't
      // produce a non-membership witness for it.
      await expect(
        buildWithdrawalProof(portalB, alice, ALICE_L1_RECIPIENT, { notes: [aliceOriginalDepositOnPortalB] }),
      ).rejects.toThrow(/Could not compute low-nullifier witness.*Cannot prove nullifier non-inclusion/);
    });

    it(
      'refund is refused when the note set mixes owners',
      async () => {
        // One refund proof spends the notes of exactly one owner. The builder compares each note's spend
        // metadata owner against the refund owner and refuses the whole set on the first mismatch, before the
        // TEE or the circuit sees it. Without that check a prover who holds one owner's keys could pad the set
        // with somebody else's note and send the total to their own L1 recipient. The build fails offline, so
        // nothing is consumed and both accounts keep their refundable notes for the tests below.
        const bobNotes = await getRefundableFrozenNotes(
          portalB.portal,
          portalB.contract,
          snapshot,
          bob,
          portalB.resolveSpendMetadata,
        );
        expect(bobNotes).toHaveLength(2);
        const aliceNotes = await getRefundableFrozenNotes(
          portalB.portal,
          portalB.contract,
          snapshot,
          alice,
          portalB.resolveSpendMetadata,
        );
        expect(aliceNotes).toHaveLength(1);

        await expect(
          buildWithdrawalProof(portalB, bob, BOB_L1_RECIPIENT, {
            notes: [...bobNotes, aliceNotes[0]],
            // Bob's two notes (300 + 600) plus Alice's 1900 change note: the helper's own amount check
            // agrees, so the build reaches the owner check the test is after.
            expectedAmount: BOB_DEPOSIT_AMOUNT_B + TRANSFER_AMOUNT + (ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT),
          }),
        ).rejects.toThrow(/does not match the refund owner/);
      },
      TIMEOUT,
    );

    it(
      'Bob refunds 2 frozen notes from portal B (his own deposit + transfer from Alice)',
      async () => {
        expect(await portalB.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await portalB.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B);

        // Snapshot Bob's spendable notes before the refund.
        bobNotesOnPortalB = await getRefundableFrozenNotes(
          portalB.portal,
          portalB.contract,
          snapshot,
          bob,
          portalB.resolveSpendMetadata,
        );
        expect(bobNotesOnPortalB).toHaveLength(2);

        // Default `notes` is all of Bob's spendable notes — both his deposit (300) and the 600
        // transfer from Alice — for a total of 900.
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
        // The remaining balance after Bob's refund is total deposit - refund amount.
        expect(await portalB.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT_B + BOB_DEPOSIT_AMOUNT_B - amount);

        // Both of Bob's notes are now marked spent in the L1 refund-nullifier set, so discovery drops them.
        expect(
          await getRefundableFrozenNotes(portalB.portal, portalB.contract, snapshot, bob, portalB.resolveSpendMetadata),
        ).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'Bob cannot refund a frozen note after he has already refunded his entire balance',
      async () => {
        const portalBalanceBefore = await portalB.getPortalBalance();
        const bobL1BalanceBefore = await portalB.getPublicTokenBalance(BOB_L1_RECIPIENT);

        // Build a fresh proof for a note that was already spent in previous test cases.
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
        // Every other negative test in this file reverts at `UnregisteredTEE` (digest binding) or
        // earlier — verifier rejection is only reachable when the signature *does* recover to a
        // registered TEE but the proof bytes don't match the public inputs the contract
        // reconstructs. We trigger it by building a real portal-B finalization for Alice's
        // remaining 1900 change note (signature is over (l2Token=B, archive=B's freeze, A's
        // amount/recipient/nullifiers), so the contract's reconstructed digest matches and TEE
        // recovery succeeds), then submitting it with Bob's proof bytes. Bob's proof commits to
        // his own (amount, recipient, nullifiers).
        //
        // The portal calls the verifier as `require(VERIFIER.verify(_proof, publicInputs), ...)`.
        // For a clean public-inputs mismatch the verifier reverts internally with `SumcheckFailed()`
        // (selector `0x9fc3a218`) instead of returning false, so that error bubbles up through the
        // require rather than the portal's `InvalidFrozenNotesRefundProof()` wrapper. The selector isn't
        // on OxidePortal's ABI, so viem surfaces it as raw bytes — match either form.
        const aliceAmount = ALICE_DEPOSIT_AMOUNT_B - TRANSFER_AMOUNT;
        const { finalization } = await buildWithdrawalProof(portalB, alice, ALICE_L1_RECIPIENT, {
          expectedAmount: aliceAmount,
        });

        const portalBalanceBefore = await portalB.getPortalBalance();
        const aliceL1BalanceBefore = await portalB.getPublicTokenBalance(ALICE_L1_RECIPIENT);

        await expect(
          submitFrozenNotesRefund(portalB, ALICE_L1_RECIPIENT, aliceAmount, finalization, bobProofForPortalB),
        ).rejects.toThrow(/SumcheckFailed|0x9fc3a218|InvalidFrozenNotesRefundProof/);

        // The revert rolled back the per-nullifier `$isRefundNullifierSpent` writes — no funds
        // moved, and Alice's note remains escapable in principle.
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
        // Portal C reuses portal A's underlying ERC20 (same L1 token contract) and portal A's TEE
        // keys (see outer `beforeAll`), so the only thing distinguishing A from C is the L2 token
        // address. Even with identical token + identical TEE, A's signature binds to A's `l2Token`
        // in the digest, so C's portal recovers a junk address from the digest it reconstructs and
        // reverts with `UnregisteredTEE()` — same as the portal-B replay test above.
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
        // Complement to the L1 portal binding above: even with portal A's notes + portal A's
        // (correct) note-hash and low-nullifier witnesses in hand, asking *portal C's* TEE to
        // produce the finalization signature must fail. The TEE silos every note hash with
        // `this.portalDomain.l2Token` (= C's L2 contract). Alice's notes were created on portal A
        // and therefore A-siloed in the creation tx's note hashes, so C's siloed recomputation
        // doesn't match any unique note hash in those creation effects — `validateSpends` throws
        // `Unique note hash not found for siloed note hash ...` before any digest is signed. This
        // is the spend-validation defence: an honest TEE can't be coerced into endorsing
        // cross-portal spends, so the cross-portal-replay attack can't even produce a valid
        // signature in the first place (independent of the L1 portal-side `UnregisteredTEE` check).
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

  describe('refund of a full batch of notes', () => {
    beforeAll(async () => {
      await fullBatchPortal.freeze();
    }, TIMEOUT);

    it(
      `Alice refunds ${MAX_FROZEN_NOTES_PER_REFUND} frozen notes in one refundFrozenNotes`,
      async () => {
        const notes = await getRefundableFrozenNotes(
          fullBatchPortal.portal,
          fullBatchPortal.contract,
          snapshot,
          alice,
          fullBatchPortal.resolveSpendMetadata,
        );
        expect(notes.map(n => n.amount.toBigInt()).sort((a, b) => Number(a - b))).toEqual(FULL_BATCH_NOTE_AMOUNTS);

        const { proof, finalization } = await buildWithdrawalProof(fullBatchPortal, alice, FULL_BATCH_L1_RECIPIENT, {
          notes,
          expectedAmount: FULL_BATCH_TOTAL,
        });
        // No slot of the proof is padding: every nullifier is a real note's.
        expect(finalization.nullifiers).toHaveLength(MAX_FROZEN_NOTES_PER_REFUND);
        expect(finalization.nullifiers.every(nullifier => !nullifier.isZero())).toBe(true);

        await submitFrozenNotesRefund(fullBatchPortal, FULL_BATCH_L1_RECIPIENT, FULL_BATCH_TOTAL, finalization, proof);

        expect(await fullBatchPortal.getPublicTokenBalance(FULL_BATCH_L1_RECIPIENT)).toBe(FULL_BATCH_TOTAL);
        expect(await fullBatchPortal.getPortalBalance()).toBe(0n);

        // Each note is spent, so the same batch cannot be refunded again.
        await expect(
          submitFrozenNotesRefund(fullBatchPortal, FULL_BATCH_L1_RECIPIENT, FULL_BATCH_TOTAL, finalization, proof),
        ).rejects.toThrow(/RefundNullifierAlreadySpent/);
      },
      TIMEOUT,
    );
  });

  describe('discovery for balances the per-tx cap would block', () => {
    // Regression for the frozen-notes refund discovery step: a user could not refund frozen notes
    // when sum(unspent_notes) > TX_AMOUNT_CAP. The portal's notes were materialized (and proven) in the outer
    // beforeAll, so the freeze — and the snapshot every read below goes through — covers both of them.
    beforeAll(async () => {
      await overCapPortal.freeze();
    }, TIMEOUT);

    it(
      'enumerates every note of an over-cap balance',
      async () => {
        const notes = await getRefundableFrozenNotes(
          overCapPortal.portal,
          overCapPortal.contract,
          snapshot,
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
