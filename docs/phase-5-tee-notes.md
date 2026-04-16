# Phase 5 - handoff notes

Working notes for resuming the Phase 5 TEE work across sessions / models. The
normative spec is still `phase-5-tee.md`; this file captures **what has been
built**, **what's next**, and **open decisions** so a new session can pick up
without rereading the transcript.

Branch: `lh/deposit-withdraw`.

## Where we are

Phase 5 has been split from Phase 6 (on-chain enforcement). The L2 Noir
contract no longer verifies the TEE signature - that work has been reverted,
but it *does* commit publicly to the `(notes_hash, exits_hash)` pair the TEE
signed over so off-chain observers (TEE evening, Phase 6 verifier) can bind
a tx to its attestation:

- `packages/l2-contracts/oxide_bridge_contract/src/config.nr` - back to
  `Config { admin, portal, l1_chain_id }` (no `tee_x_hi/lo`, `tee_y_hi/lo`).
- `packages/l2-contracts/oxide_bridge_contract/src/main.nr` - `claim` and
  `withdraw` both take trailing `notes_hash, exits_hash: Field` args and
  `enqueue_self._yeet(notes_hash, exits_hash)` at the end of the private
  body. `_yeet` is `#[external("public")] #[only_self]` and emits the
  `OxideBinding` event so the commitment lands in the tx's public logs.
  No on-chain verification yet - Phase 6 will insert the `tee_sig` check
  between `consume_l1_to_l2_message -> balances.add` on claim and
  `sub -> message_portal` on withdraw. The `TEE_SEAM:` comment block at
  the bottom of `main.nr` documents the additive wiring.
- `packages/l2-contracts/oxide_bridge_test/src/lib.nr` - back to only the
  `constant_secret_matches_portal` test.
- `packages/l2-contracts/oxide_bridge_contract/src/tee_digest.nr` - deleted.
- `packages/l2-contracts/artifacts/OxideBridge.ts` - regenerated via
  `aztec compile --package oxide_bridge_contract && ./scripts/codegen.sh`
  so the e2e tests see the new 6-arg `claim` / 5-arg `withdraw` signatures
  and the `OxideBinding` event ABI.

The off-chain TS TEE lives in `packages/tee/` and currently:

- `src/signer.ts` - `LocalSigner` wraps `Secp256k1Signer`, signs a 32-byte
  digest into 65 bytes (`r || s || v`) for L1 `ECDSA.recover`. No pubX / pubY
  on the surface - Noir will not verify, so only the eth address matters
  (registry key).
- `src/digest.ts` - `TeeConfig = { l2Bridge, tokenAddress, l1Portal,
  l1ChainId, rollupVersion }` and three digest builders: `buildDepositDigest`,
  `buildWithdrawalInitDigest`, `buildWithdrawalFinalDigest`. Preimage layout
  is `l2BlockHash || u32_be(len) || items... || config_bytes` (sha256).
- `src/content_hash.ts` - TS mirror of `oxide_bridge_contract/src/content_hash.nr`.
  Kept in-tree (not cross-imported) so l2-contracts -> tee doesn't cycle.
  Byte-for-byte parity with Noir.
- `src/note.ts` - `NotePreimage`, `rawNoteHash`, `innerNullifier` (both Phase 5
  stubs - real derivation lives in the `uint-note` aztec-nr crate),
  `computeUniqueSiloedNoteHash`, `computeSiloedNullifier`. The non-stub parts
  compose through `@aztec/stdlib/hash` (`siloNoteHash`,
  `computeNoteHashNonce`, `computeUniqueNoteHash`, `siloNullifier`).
- `src/clients.ts` - `L1Client` / `L2Client` interfaces plus
  `InMemoryL1Client` / `InMemoryL2Client` fakes. `L1Client` exposes
  `getFinalizedBlock()`, `getInboxRoot(checkpointNumber)`,
  `findOutboxInclusion(messageHash)`, and `getOutboxRoot(epochNumber)`.
  The inbox has no `find*` lookup - the caller must know `messageLeafIndex`
  and supply the `inboxSiblingPath` themselves; the TEE verifies the path
  against the root returned by `getInboxRoot`. `InMemoryL1Client` exposes
  a test-only `getInboxSiblingPath(leafIndex)` helper so tests can fetch
  the path they just sealed. `L2Client` exposes `getBlockHash()` (proven-
  block policy per `phase-5-tee.md`), `getTxEffect(txHash)`, and
  `isAncestor(candidate, descendant)`. `L2TxEffect` shape is
  `{ blockHash, nullifiers, notes, oxideBindings }` with each
  `OxideBinding = { notesHash, exitsHash }`.
- `src/merkle.ts` - `sha256Trunc` binary merkle tree + `MerkleTree`
  helper. `InMemoryL1Client.registerInboxCheckpoint` /
  `registerOutboxEpoch` build real trees so verification in tests is
  non-trivial (wrong leaves / wrong paths produce root mismatches).
- `src/tee.ts` - chain-aware API. Constructor is
  `new TEE({ signer, l1Client, l2Client, config })`. Per-call inputs are
  user intent + private material + any caller-supplied witnesses the TEE
  should verify; chain-sourced fields are fetched:
  - `breakfast({ recipient, amount, sharedSecret, noteRandomness,
    messageLeafIndex, inboxSiblingPath })` - derives the claim content
    hash and the L1ToL2 message hash from caller-supplied intent +
    `messageLeafIndex`, derives nullifier + unique siloed note hash,
    verifies the caller-supplied `inboxSiblingPath` against
    `getInboxRoot(checkpointNumber)` (mirrors the Portal's view of the
    inbox), pins the digest to the current L2 block hash, and signs.
    `messageLeafIndex` + `inboxSiblingPath` are caller inputs rather than
    TEE lookups - this matches the reference in `phase-5-tee.md` and
    makes the root check a real verification (supplying a wrong path /
    index fails) rather than a tautology against the TEE's own lookup.
  - `afternoon({ notesToExit, changeNote, changeNoteIndex, nskM, l1Recipient,
    exitAmount })` - derives siloed nullifiers, change note (if any), exit
    L2->L1 message hash, pins to the current L2 block hash, and signs the
    withdrawal-init digest. Still enforces value conservation.
  - `evening({ l1Recipient, exitAmount, withdrawalDigest,
    requiredNullifiers, validNotes, initiationL2BlockHash, txHash })` -
    recomputes the exit message hash, fetches the L2 tx effect, checks
    ancestry of the initiation block, asserts every required nullifier
    and valid note appears in the tx, asserts exactly one `OxideBinding`
    matching the afternoon `notesHash` / `exitsHash`, verifies the outbox
    path against `getOutboxRoot(epochNumber)`, reads the finalized L1
    block, and signs. Returns epoch/leaf/finalized block number.
- `test/tee.test.ts` - 32 tests passing. Adds tx-effect + ancestry
  coverage on top of the earlier merkle tamper tests: unregistered tx
  effect, missing ancestry, missing nullifier, missing note, missing
  `OxideBinding`, `OxideBinding.notesHash` mismatch, later-block tx with
  registered ancestry. Breakfast also covers caller-supplied-path
  failures: wrong-length `inboxSiblingPath`, unsealed checkpoint,
  tampered path that doesn't reconstruct the root, and a tampered
  checkpoint whose leaf disagrees with the real message hash. Covers
  determinism, note-randomness influence, value-conservation throw,
  null-change-note path, signature recovery on all three digests, and
  client-fake miss paths.

L1 side - Phase 6 groundwork already in tree:

- `packages/l1-contracts/src/TeeRegistry.sol` + `test/TeeRegistry.t.sol` -
  owner-gated `addTee` / `removeTee`, `isRegisteredTee` view. 7 tests
  passing. The portal does not consult it yet.

## What's next

Chain-aware refactor, merkle path verification, and L2 tx-effect /
ancestry verification are all done. The TEE now matches the Phase 5
reference except for two explicitly-Phase-6 checks (registry membership
and `isWithdrawalSpent`) and the real chain client implementations.
Remaining work:

1. **Real L1 client** - implement `L1Client` against viem's `PublicClient`.
   `getFinalizedBlock()` maps to `getBlock({ blockTag: "finalized" })`.
   `getInboxRoot` reads the inbox contract storage for the requested
   checkpoint; `findOutboxInclusion` + `getOutboxRoot` read the rollup
   outbox. Hash scheme must match `src/merkle.ts` (`sha256Trunc`). The
   inbox has no `findInboxLeafIndex` - the caller / orchestrator is
   responsible for knowing `messageLeafIndex` and fetching
   `inboxSiblingPath` (e.g. from Inbox events) and passing them into
   `breakfast`.
2. **Real L2 client** - implement `L2Client` against an Aztec node / PXE
   handle. `getBlockHash()` pulls the latest *proven* block;
   `getTxEffect(txHash)` resolves to the real tx effect; `isAncestor`
   walks `parentHash` (or uses whatever ancestry primitive the node
   exposes).
3. **OxideBinding public-log decoder** - the current verification
   assumes the L2 client returns `oxideBindings: OxideBinding[]` already
   filtered. The real client needs to parse public logs, recognize the
   bridge's binding log by contract address / tag, and decode
   `(notesHash, exitsHash)` from the log payload. The bridge now emits
   the log via the `OxideBinding` event from `_yeet`, so the tag shape
   is whatever `#[event]` derives (inspect the regenerated
   `artifacts/OxideBridge.ts` `events.OxideBinding` entry to pin the
   selector when wiring the real decoder).

### Note-randomness gap (still open)

`NotePreimage.randomness` is still caller-supplied. The parallel workstream
redesigning how the claim tx bakes randomness into the credited note lands
outside this refactor; once it lands, the TEE either derives randomness from
public data or reads it off the L2 note-hash tree. **Don't try to fix this
here.** Point at this paragraph when it comes up.

### Open decisions

- **L2 block pinning.** Current `L2Client.getBlockHash()` is policy-free -
  the in-memory fake returns whatever the test sets. Real client should
  prefer `proven` over `latest` to stay robust to reorgs.
- **L1 freshness.** `InMemoryL1Client.getFinalizedBlock()` returns a fixed
  block. Real client should map to viem's `blockTag: "finalized"`.
- **Client interface placement.** Currently in `packages/tee/src/clients.ts`.
  Move to a shared `packages/chain-clients` only if a second consumer
  appears - not before.
- **Unit-test strategy.** 19 tests green via `InMemoryL1Client` /
  `InMemoryL2Client`. Don't spin up sandbox in unit tests. End-to-end
  sandbox coverage belongs in `packages/l2-contracts/test/` once Phase 6
  lands.

## Key files to read first when resuming

- `docs/phase-5-tee.md` - normative spec, has the reference TS for all three
  methods with the chain reads spelled out.
- `docs/phase-6-enforcement.md` - where the L1 TeeRegistry + portal
  verification will land.
- `packages/tee/src/tee.ts` - current primitive-input implementation.
- `packages/tee/test/tee.test.ts` - passing tests; they pin the current
  surface and must stay green (or be updated together with the refactor).

## Verification checklist for the refactor

- `cd packages/tee && yarn typecheck` clean.
- `cd packages/tee && yarn test` - 32 tests (or more) passing.
- `cd packages/l2-contracts && yarn typecheck` clean (it depends on
  `@oxide/tee` via workspace).
- Nargo still green: `export PATH="/Users/lasseherskind/.aztec/current/bin:$PATH" && cd packages/l2-contracts && nargo test`
  (the bash tool's non-interactive shell doesn't inherit PATH from
  `~/.zshrc`, which is why the explicit export is needed).
