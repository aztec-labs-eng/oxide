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
  `getFinalizedBlock()`, `getInboxRoot(checkpointNumber)`, and
  `getOutboxRoot(epochNumber)`. Neither inbox nor outbox has a `find*`
  lookup - the caller must know `messageLeafIndex` /
  `(outboxEpochNumber, outboxLeafIndex)` and supply the corresponding
  sibling path themselves; the TEE verifies the paths against the roots
  returned by `getInboxRoot` / `getOutboxRoot`. `InMemoryL1Client`
  exposes test-only `getInboxSiblingPath(leafIndex)` /
  `getOutboxSiblingPath(epochNumber, leafIndex)` helpers so tests can
  fetch the paths they just sealed. `L2Client` exposes `getBlockHash()` (proven-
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
    requiredNullifiers, validNotes, initiationL2BlockHash, txHash,
    outboxEpochNumber, outboxLeafIndex, outboxSiblingPath })` -
    recomputes the exit message hash, fetches the L2 tx effect, checks
    ancestry of the initiation block, asserts every required nullifier
    and valid note appears in the tx, asserts exactly one `OxideBinding`
    matching the afternoon `notesHash` / `exitsHash`, **recomputes the
    afternoon digest from the evening inputs and refuses to sign if the
    caller-supplied `withdrawalDigest` disagrees** (otherwise the final
    signature could bind to an arbitrary blob the caller controls),
    verifies the caller-supplied outbox witness against
    `getOutboxRoot(outboxEpochNumber)`, reads the finalized L1 block,
    and signs. Returns epoch/leaf/finalized block number. The outbox
    witness is caller-supplied rather than looked up by message hash
    because two withdrawals with the same `(l1Recipient, exitAmount)`
    produce the same message hash and a hash-keyed index is last-wins.
- `test/tee.test.ts` - 39 tests passing. Adds tx-effect + ancestry
  coverage on top of the earlier merkle tamper tests: unregistered tx
  effect, missing ancestry, missing nullifier, missing note, missing
  `OxideBinding`, `OxideBinding.notesHash` / `exitsHash` mismatch,
  `oxideBindings.length > 1`, caller-supplied `withdrawalDigest`
  mismatch (both bit-tampered and wrong-exit variants), outbox
  caller-supplied-witness failures (unsealed epoch, tampered path,
  wrong leaf index, empty path), later-block tx with registered
  ancestry. Breakfast also covers caller-supplied-path failures:
  wrong-length `inboxSiblingPath`, unsealed checkpoint, tampered path
  that doesn't reconstruct the root, and a tampered checkpoint whose
  leaf disagrees with the real message hash. Afternoon covers the
  change-note-without-spent-notes reject path. Also covers
  determinism, note-randomness influence, value-conservation throw,
  null-change-note path, signature recovery on all three digests.

L1 side - Phase 6 groundwork already in tree:

- `packages/l1-contracts/src/TeeRegistry.sol` + `test/TeeRegistry.t.sol` -
  owner-gated `addTee` / `removeTee`, `isRegisteredTee` view. 7 tests
  passing. The portal does not consult it yet.

## What's next

Chain-aware refactor, merkle path verification, L2 tx-effect / ancestry
verification, and the real chain client implementations are all in tree.
The TEE now matches the Phase 5 reference except for two
explicitly-Phase-6 checks (registry membership and `isWithdrawalSpent`)
and a real ancestry primitive on the L2 side.

Shipped in `packages/tee/src/adapters/`:

1. **`ViemL1Client`** - implements `L1Client` against viem's
   `PublicClient`. `getFinalizedBlock` -> `getBlock({ blockTag: "finalized" })`;
   `getInboxRoot(checkpoint)` -> `Inbox.getRoot(uint256)`;
   `getOutboxRoot(epoch)` -> `Outbox.getRootData(uint256)`. Inbox /
   Outbox ABIs are inlined (two functions) so tee doesn't depend on
   `@aztec/l1-artifacts`.
2. **`AztecNodeL2Client`** - implements `L2Client` against an
   `AztecNode` handle. `getBlockHash` fetches
   `node.getBlockHeader(getProvenBlockNumber())` and returns its hash.
   `getTxEffect` resolves `node.getTxEffect(TxHash.fromField(...))` and
   maps (`l2BlockHash`, `nullifiers`, `noteHashes`, decoded OxideBinding
   logs) into the TEE's `L2TxEffect`.
3. **`decodeOxideBindings`** - filters `PublicLog[]` down to logs
   emitted by the bridge whose first field equals
   `computeLogTag(OXIDE_BINDING_EVENT_SELECTOR, DomainSeparator.EVENT_LOG_TAG)`
   (tagged public events put the log tag at `fields[0]`, not the raw
   selector - mirror of `@aztec/aztec.js/api/events.ts`). The remaining
   fields are decoded as `(notes_hash, exits_hash)` via `decodeFromAbi`
   on `log.getEmittedFieldsWithoutTag()`. Selector (`0x4c971d90`) +
   abi-type shape is pinned in `adapters/oxide_binding_log.ts` so a
   regen drift fails fast (see the `matches the artifact value` unit
   test).

The biggest known gap is ancestry:

- **`AztecNodeL2Client.isAncestor` is a stub.** The `AztecNode`
  interface currently exposes no hash -> number lookup and no direct
  ancestry primitive (`getBlockHeaderByArchive` keys on archive root,
  not block hash). The adapter returns `true` with a prominent TODO;
  evening effectively skips the ancestry check when run against the
  real node. A Phase 6 cleanup should either add an ancestry RPC or
  walk `parentHash` from the descendant backwards within the proven
  window.

E2E wiring is in tree at
`packages/l2-contracts/test/e2e/tee.test.ts`. It drives
`deposit -> breakfast -> claim -> withdraw -> afternoon -> evening`
against a running sandbox, uses `ViemL1Client` + `AztecNodeL2Client`,
and passes the TEE-computed `(notesHash, exitsHash)` into
`bridge.claim` / `bridge.withdraw` so the `_yeet` public log matches
what `evening` recomputes.

The inbox path is sourced from L1 via
`ViemL1Client.getInboxSiblingPath(leafIndex)`, which scans
`Inbox.MessageSent` events for the containing checkpoint, rebuilds
the height-`INBOX_TREE_HEIGHT` subtree with `sha256Trunc`, and
returns the leaf's sibling path after double-checking the
reconstructed root against `Inbox.getRoot(checkpoint)`. Breakfast
always verifies this path - no strictness toggle.

The remaining lax-strictness toggles are `txNullifiersPresent: false`
and `txNotesPresent: false`, both still gated on the note-randomness
gap below.

### Note-randomness gap (still open)

`NotePreimage.randomness` is still caller-supplied. The parallel workstream
redesigning how the claim tx bakes randomness into the credited note lands
outside this refactor; once it lands, the TEE either derives randomness from
public data or reads it off the L2 note-hash tree. **Don't try to fix this
here.** Point at this paragraph when it comes up.

### Open decisions

- **L2 block pinning.** `AztecNodeL2Client.getBlockHash` pulls the
  latest proven block (via `getProvenBlockNumber` +
  `getBlockHeader(number)`). In-memory fake still returns whatever the
  test sets.
- **L1 freshness.** `ViemL1Client.getFinalizedBlock` maps to viem's
  `blockTag: "finalized"`. On anvil this may return a stubbed finalized
  tag; the e2e test has to handle that if it cares about strict
  finality.
- **Client interface placement.** `L1Client` / `L2Client` interfaces
  still in `packages/tee/src/clients.ts`; real adapters in
  `packages/tee/src/adapters/`. Move to a shared `packages/chain-clients`
  only if a second consumer appears.
- **Unit-test strategy.** Adapter-level unit tests run without a
  sandbox (see `test/oxide_binding_log.test.ts`). Real-chain coverage
  belongs in `packages/tee/test/e2e/`.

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
- `cd packages/tee && yarn test` - 46 tests passing (39 TEE + 7
  OxideBinding decoder).
- `cd packages/l2-contracts && yarn typecheck` clean (it depends on
  `@oxide/tee` via workspace).
- With a sandbox running, `cd packages/l2-contracts && yarn test:e2e`
  runs both `claim.test.ts` and `tee.test.ts`. The TEE test uses
  lax strictness + chain-sourced inbox/outbox witnesses; expect
  warning lines from `[tee] [strictness.txNullifiersPresent=false]`
  / `[strictness.txNotesPresent=false]` in stderr - that's the
  note-randomness gap logging itself, not a failure.
- Nargo still green: `export PATH="/Users/lasseherskind/.aztec/current/bin:$PATH" && cd packages/l2-contracts && nargo test`
  (the bash tool's non-interactive shell doesn't inherit PATH from
  `~/.zshrc`, which is why the explicit export is needed).
