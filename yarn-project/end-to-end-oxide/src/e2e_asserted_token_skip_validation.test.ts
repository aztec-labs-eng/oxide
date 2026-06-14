// Proves the AssertedToken note-discovery optimization (delivery.nr::note_handler): once a note has
// been validated and its `note_creation_tx_hash` capsule written, a later sync of the SAME note must
// NOT re-run `validate_note` — i.e. it must not re-issue the per-note `get_tx_effect` node RPC.
//
// The measurement is the per-simulation node-RPC benchmark the PXE already records:
// `balance_of_private(owner).simulate({ includeMetadata: true }).stats.nodeRPCCalls.perMethod`. That
// counter is scoped to a single utility simulation (the owner's discovery/`validate_note` path), so
// it isolates the discovery RPCs cleanly and is immune to client-side `get_tx_effect` calls made
// elsewhere (e.g. `produce_ancestor_effects_hints` during a spend).
//
// CRITICAL (why advanceL2Block is mandatory): the PXE caches per-contract discovery PER ANCHOR
// BLOCK (ContractSyncService). Two syncs in the same block => the 2nd is a cache hit and
// `note_handler` never re-runs, giving getTxEffect == 0 for the WRONG reason. We advance the anchor
// block between the two syncs so the cache is wiped and `note_handler` actually re-runs over the
// re-delivered tagged log (still inside the 24h MAX_TX_LIFETIME window) — only then does the
// contract-level skip get exercised. We also assert the FIRST sync issued >= 1 getTxEffect, so a
// 0/0 misconfiguration (path never validated at all) is caught instead of passing silently.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { TxHash } from '@aztec/stdlib/tx';

import { getFrozenNotesRefundCandidates } from '@oxide/oxide-client/frozen_notes.js';

import { jest } from '@jest/globals';

import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const DEPOSIT_AMOUNT = 1_000n;

// Count `get_tx_effect` node RPCs made inside ONE PXE sync of `owner`'s notes. `balance_of_private`
// is a `#[external("utility")]` fn; simulating it runs `ensureContractSynced` -> the contract's
// `note_handler` -> (maybe) `validate_note` -> `get_tx_effect`. The benchmark stat is per-simulation,
// so this is exactly the discovery RPC count for this owner and nothing else.
async function syncAndCountGetTxEffect(
  portal: Portal,
  owner: AztecAddress,
): Promise<{ balance: bigint; getTxEffectCalls: number }> {
  const sim = await portal.contract.methods.balance_of_private(owner).simulate({ from: owner, includeMetadata: true });
  return {
    balance: sim.result as bigint,
    getTxEffectCalls: sim.stats?.nodeRPCCalls?.perMethod?.getTxEffect?.times.length ?? 0,
  };
}

// Like syncAndCountGetTxEffect, but also returns getBlockHashMembershipWitness — the archive
// membership check is reached ONLY by validate_note (is_block_in_archive), and unlike get_tx_effect
// it has no per-note discovery baseline, so its count is an EXACT tally of validate_note calls in
// the sync. allCounts is logged so the full per-method breakdown is visible.
async function syncAndCountRpcs(
  portal: Portal,
  owner: AztecAddress,
): Promise<{ balance: bigint; getTxEffect: number; validateNoteCalls: number; allCounts: Record<string, number> }> {
  const sim = await portal.contract.methods.balance_of_private(owner).simulate({ from: owner, includeMetadata: true });
  const perMethod = (sim.stats?.nodeRPCCalls?.perMethod ?? {}) as Record<string, { times: number[] }>;
  const allCounts: Record<string, number> = {};
  for (const [method, calls] of Object.entries(perMethod)) {
    allCounts[method] = calls.times.length;
  }
  return {
    balance: sim.result as bigint,
    getTxEffect: allCounts.getTxEffect ?? 0,
    validateNoteCalls: allCounts.getBlockHashMembershipWitness ?? 0,
    allCounts,
  };
}

describe('e2e_asserted_token_skip_validation', () => {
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

  it(
    're-syncing an already-validated note does not re-issue validate_note (no extra get_tx_effect RPC)',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      // Give Bob a SETTLED note: Alice deposits + claims, then transfers to Bob.
      logger.info('Funding Alice and transferring a note to Bob');
      const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      await portal.claim(alice, DEPOSIT_AMOUNT, messageSecret, event!.leafIndex, event!.messageKey);
      await portal.transfer(alice, bob, DEPOSIT_AMOUNT);

      // Sync #1: Bob's note_handler discovers + validates the note (validate_note runs, capsule
      // written, note stored). Expect at least one get_tx_effect — this both establishes the
      // baseline and guards against a 0/0 false pass.
      logger.info('Sync #1: first discovery (validate_note expected to run)');
      const first = await syncAndCountGetTxEffect(portal, bob);
      expect(first.balance).toBe(DEPOSIT_AMOUNT);
      expect(first.getTxEffectCalls).toBeGreaterThanOrEqual(1);

      // Advance the anchor block so the per-anchor-block contract-sync cache is wiped and
      // note_handler re-runs on the next sync (the tagged log is re-delivered within the 24h window).
      logger.info('Advancing the anchor block to force a fresh discovery pass');
      await rollupSetup.advanceL2Block(1);

      // Sync #2 (measured): the same note is re-discovered, but its note_creation_tx_hash capsule is
      // already present, so note_handler takes the "Skipped already-validated note" branch and does
      // NOT call validate_note. Its get_tx_effect RPC must therefore not be re-issued.
      logger.info('Sync #2: re-discovery (validate_note expected to be skipped)');
      const second = await syncAndCountGetTxEffect(portal, bob);
      logger.info(
        `[skip-hit] get_tx_effect node-RPC count — sync #1: ${first.getTxEffectCalls}, sync #2 (post-skip): ${second.getTxEffectCalls}`,
      );
      expect(second.balance).toBe(DEPOSIT_AMOUNT); // note still correct
      // sync #1 issues two get_tx_effect RPCs for this note: one inside validate_note, plus one
      // from PXE's own discovery machinery (fetching the creation tx's effect). sync #2 takes the
      // skip branch, so validate_note's get_tx_effect is gone and only PXE's baseline fetch remains.
      // The second sync must therefore issue strictly fewer get_tx_effect RPCs than the first
      // (observed: 2 -> 1 — i.e. validate_note's per-note RPC eliminated on re-sync).
      expect(second.getTxEffectCalls).toBeLessThan(first.getTxEffectCalls);
    },
    TIMEOUT,
  );

  it(
    'a note skipped on re-sync keeps a nonzero creationTxHash (capsule preserved through the skip path)',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

      const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
      await portal.claim(alice, DEPOSIT_AMOUNT, messageSecret, event!.leafIndex, event!.messageKey);
      await portal.transfer(alice, bob, DEPOSIT_AMOUNT);

      // Validate once (writes the capsule), then force a second pass that goes through the skip
      // branch (cache wiped by the block advance). The skip path must NOT drop the capsule.
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT); // sync #1: validate + capsule
      await rollupSetup.advanceL2Block(1);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT); // sync #2: skip branch

      // The settled note's nullification effect must carry a nonzero creation_tx_hash — i.e. the
      // capsule written on the first pass is still readable after the skip. (A dropped capsule would
      // surface as creationTxHash == 0 and hard-fail squashTransientPairs for a settled note.)
      const candidates = await getFrozenNotesRefundCandidates(portal.contract, bob);
      expect(candidates.length).toBe(1);
      expect(candidates[0].creationTxHash.equals(TxHash.zero())).toBe(false);

      // And the note is actually spendable (a settled spend reads the capsule too).
      await portal.transfer(bob, alice, DEPOSIT_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(0n);
      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );
});

// Own RollupSetup (and therefore its own PXE tagging stores) so the seed transfers below start from
// a fresh sender->recipient tagging index, independent of the tests above. Sharing one PXE would let
// those tests' alice->bob sends stack onto this one's and approach the tagging window in a full run.
describe('e2e_asserted_token_skip_validation (scale)', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(1_800_000);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    [alice, bob] = rollupSetup.context.accounts;
  }, 1_800_000);

  afterAll(() => rollupSetup.teardown());

  // Closest to the real steady state: an account that already has many validated notes and picks up
  // a few new ones. Proves (a) the skip scales — re-syncing N already-validated notes re-validates
  // none of them — and (b) discrimination — in a mixed sync only the genuinely-new notes validate,
  // the already-validated ones are skipped (a false-skip here would be a validation bypass).
  // validate_note calls are counted exactly via getBlockHashMembershipWitness (archive check),
  // which has no per-note discovery baseline.
  // Note: the note count is kept modest because PXE's sender tagging window (length 20) caps how
  // many sends one sender->recipient pair can make before finalization, and this fake-prove harness
  // never advances the finalized index. The dedup logic is per-note, so the bulk-skip + discrimination
  // behavior proven at this size holds for any N.
  it('skips re-validation in bulk and re-validates only new notes (8 already-validated + 2 new)', async () => {
    const SEED = 8;
    const NEW = 2;
    const PER = 1n;
    const TOTAL = BigInt(SEED + NEW) * PER;

    const portal = await factory.deployPortal({ mintAmount: TOTAL });

    // Fund Alice with enough to mint SEED+NEW separate 1-unit notes for Bob.
    const { messageSecret, event } = await portal.deposit(alice, TOTAL);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.claim(alice, TOTAL, messageSecret, event!.leafIndex, event!.messageKey);

    // Seed Bob with SEED notes — one per transfer, each its own tagged log.
    logger.info(`Seeding Bob with ${SEED} notes`);
    for (let i = 0; i < SEED; i++) {
      await portal.transfer(alice, bob, PER);
    }

    // Sync #1 (seed): every note is discovered + validated for the first time.
    const seed = await syncAndCountRpcs(portal, bob);
    logger.info(`[scale] seed sync per-method RPCs: ${JSON.stringify(seed.allCounts)}`);
    expect(seed.balance).toBe(BigInt(SEED) * PER);
    expect(seed.validateNoteCalls).toBe(SEED); // all SEED notes validated

    // Advance the anchor block so the PXE per-anchor-block sync cache is wiped and note_handler
    // re-runs over every re-delivered log (otherwise sync #2 is a cache hit, not the real skip).
    await rollupSetup.advanceL2Block(1);

    // Sync #2 (all-skip): every note already has its capsule → none re-validate.
    const allSkip = await syncAndCountRpcs(portal, bob);
    logger.info(`[scale] all-skip sync per-method RPCs: ${JSON.stringify(allSkip.allCounts)}`);
    expect(allSkip.balance).toBe(BigInt(SEED) * PER);
    expect(allSkip.validateNoteCalls).toBe(0); // bulk skip: not one of the SEED notes re-validated
    expect(allSkip.getTxEffect).toBeLessThan(seed.getTxEffect); // overall RPC load drops too

    // Add NEW brand-new notes for Bob (these advance the chain, wiping the cache again).
    logger.info(`Adding ${NEW} new notes for Bob`);
    for (let i = 0; i < NEW; i++) {
      await portal.transfer(alice, bob, PER);
    }

    // Sync #3 (mixed): the SEED old notes skip, only the NEW ones validate.
    const mixed = await syncAndCountRpcs(portal, bob);
    logger.info(`[scale] mixed sync per-method RPCs: ${JSON.stringify(mixed.allCounts)}`);
    expect(mixed.balance).toBe(BigInt(SEED + NEW) * PER);
    // Exactly the NEW notes re-validate; the SEED already-validated notes are skipped. If an old
    // note were re-validated this would exceed NEW; if a new note were wrongly skipped (a
    // validation bypass) it would be under NEW.
    expect(mixed.validateNoteCalls).toBe(NEW);
  }, 1_800_000);
});
