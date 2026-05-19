# Oxide — Technical Design

## 1. High-Level Overview

Oxide is a privacy-preserving bridge between an Ethereum L1 ERC20 and a private, note-based ERC20 on an Aztec L2 rollup. It lets users deposit a public ERC20 on L1, receive a stealth-addressed private note on L2, transfer privately on L2, and later burn notes on L2 to release the underlying ERC20 to an L1 address.

The bridge is built around three trust anchors:

1. **An Aztec L2 rollup** — provides the underlying note hash tree, nullifier tree, archive tree, inbox and outbox.
2. **An AWS Nitro Enclave (TEE)** — runs an "attestation signer" that observes simulated L2 operations and attaches signatures binding each created note, each L2→L1 exit message, and each consumed L1→L2 deposit to a deterministic preimage that the L2 contract and the L1 portal re-derive on consumption.
3. **The L1 `TEEPortal` contract** — escrows the ERC20, gates deposits via Predicate, allow-lists Nitro PCR0 measurements, registers TEE signers, finalizes L2→L1 withdrawals against the rollup's proven archive, and exposes two recovery paths once the rollup is replaced.

The threat model assumes the operator hosting the enclave is untrusted. All client→enclave traffic is HPKE-sealed to a static X25519 key whose pubkey is committed in the Nitro `user_data` field; the operator only ever sees ciphertext plus a single plaintext `getAttestation` call.

Two exit paths exist beyond a normal proven withdrawal:

- **Pending-message withdrawal** — replay an in-flight L2→L1 message after the rollup is replaced and the portal is frozen.
- **Forced exit (escape-door)** — drain L1 escrow directly against the frozen archive, without any L2 cooperation. Two sub-flavors, each with its own Noir circuit and TEE signing domain, share the umbrella name:
  - **Frozen-notes forced exit** — escape L2 notes, via the `asserted_token_escape_door` circuit and `TEEPortal.withdrawFrozenNotes`.
  - **Unclaimed-deposit forced exit** — refund an L1→L2 deposit that the L2 contract never consumed before freeze, via the `unclaimed_deposit_escape_door` circuit and `TEEPortal.withdrawUnclaimedDeposit`.

  These are the only paths that don't require the L2 rollup to continue producing blocks. The two flavors are mutually exclusive per deposit (a deposit was either claimed on L2 before freeze, in which case only its resulting note is eligible for a frozen-notes exit, or it was not claimed and only an unclaimed-deposit exit applies); they share `$isForcedExitNullifierSpent` for per-nullifier replay protection because one map is simpler than two parallel maps, not because either route can race the other.

Bridge identity (L1 portal address, L1 chain id, L2 contract address, rollup version) is hard-coded into the enclave image so PCR0 commits to it; the L1 allow-list of PCR0 measurements therefore implicitly fixes which deployment a given enclave can sign for. Distinct bridges require distinct EIFs.

---

## 2. Core Protocol

### 2.1 Components & trust model

| Component                                        | Trusted for                                                | Trust source                                                      |
| ------------------------------------------------ | ---------------------------------------------------------- | ----------------------------------------------------------------- |
| L1 `TEEPortal`                                   | escrow, PCR0 allow-list, freeze, replay guards             | deployed bytecode + owner key                                     |
| L1 `NitroValidator` + `CertManager` (oxide-fork) | COSE parsing & ECDSA-P384 verify against AWS Nitro root    | AWS Nitro root cert hard-coded                                    |
| L1 `FrozenNotesEscapeDoorVerifier` (auto-gen Honk) | verify the frozen-notes-exit Noir proof                    | generated from `asserted_token_escape_door` vk                    |
| L1 `UnclaimedDepositEscapeDoorVerifier` (auto-gen Honk) | verify the unclaimed-deposit-exit Noir proof          | generated from `unclaimed_deposit_escape_door` vk                 |
| L2 `AssertedTokenContract`                       | enforce `approved_signers`, recompute commitments, balance | constructor-time `portal_address` binding                         |
| Aztec rollup                                     | block production, archive, inbox, outbox                   | until frozen                                                      |
| TEE enclave (Nitro PCR0)                         | sign-only attestations bound to operation preimage         | Nitro attestation chain, allow-listed PCR0, L2 `approved_signers` |
| Enclave operator (EC2 host)                      | nothing (only ciphertext + `getAttestation`)               | HPKE seal to enclave's X25519 key                                 |

The enclave never performs side effects. It only validates a fully witnessed operation and signs the resulting commitments; the unsigned operation is then sent by the client to L2.

### 2.2 Keys

Per enclave, three keypairs:

- **Grumpkin Schnorr** (`pubKeyX`, `pubKeyY`): signs the per-note and per-exit preimage that the L2 contract verifies via `schnorr::verify`.
- **secp256k1 ECDSA** (`ethAddress` derived): signs the L1 finalization digests (`TEE_SIG_DOMAIN_EXIT_FINALIZED`, `TEE_SIG_DOMAIN_FROZEN_NOTES_EXIT`, `TEE_SIG_DOMAIN_UNCLAIMED_DEPOSIT_EXIT`); the portal recovers the address via `ECDSA.recover`.
- **X25519** (`encryptionPublicKey`): static enclave-side HPKE recipient key for RFC 9180 sealed RPC.

All three are generated once at enclave boot and bound together in a single SHA-256 commitment placed in Nitro `user_data`:

```
sha256(
  ATTESTATION_USER_DATA_DOMAIN("oxide-tee/v1", 12 bytes) ||
  pubKeyX(32) || pubKeyY(32) || ethAddress(20) || x25519PubKey(32)
)
```

Deployment-context fields are *not* in this preimage — PCR0 already commits to them via the enclave image. Mirror of this hash: `TEERegistrationLib._userDataDigest` and `@oxide/tee-attestation/user_data.ts`.

### 2.3 TEE Registration (4-stage pipeline)

Triggered permissionlessly by anyone; gated only on the PCR0 being in `$approvedTeePcr0` (owner-managed). Because `registerTee` would otherwise exceed the EIP-7883/Osaka per-tx limit (~16.78M gas), expensive verification is staged ahead of time and cached in the CertManager / NitroValidator:

1. **PCR0 allowlist** (owner): `setApprovedTeePcr0(keccak256(pcr0), true)`.
2. **CA chain staging**: for each cabundle intermediate, root→leaf, call `verifyTeeCACert(cert, parentCertHash)`. `CertManager` walks the cert, verifies its ECDSA-P384 signature with the parent's pubkey via the oxide-forked `ECDSA384Jacobian` (Jacobian coords; ~4.5× cheaper than the upstream affine variant under Osaka), and caches the parsed cert keyed by `keccak256(certBytes)`.
3. **Leaf cert staging**: `verifyTeeClientCert(leafCert, parentCertHash)` does the same for the per-attestation enclave leaf, plus an extra "isClient" constraint. Caching the leaf saves ~9M gas on the eventual `registerTee`.
4. **COSE-Sign1 staging** (two transactions):
   - `verifyTeeAttestationHash(attestationTbs)` computes `SHA-384(tbs)` (~6-10M gas on a 3-5 KB TBS) and stores it under `attestationSha384[keccak256(tbs)]`.
   - `verifyTeeAttestationSig(tbsKeccak, signature, leafCertHash)` verifies the COSE ECDSA-P384 signature against the staged hash with the staged leaf's pubkey and binds `verifiedAttestationLeaf[tbsKeccak] = leafCertHash`.

   The binding is essential: if the staged sig only said "this TBS was signed by *some* AWS-chained leaf", an attacker holding any AWS-issued leaf could sign a TBS embedding *another* enclave's cert + attacker-chosen PCR0 / `user_data` and pass the inline check. Binding `tbsKeccak → leafCertHash` forces `validateAttestation` to short-circuit only when the staged leaf matches the leaf cert actually embedded in the TBS.

5. **`registerTee(attestationTbs, signature, pubKeyX, pubKeyY, tee, x25519PubKey)`** — does the rest inline (CBOR parsing + storage):
   - `INitroValidator.validateAttestation` reparses the CBOR. If the four caches above are populated for this TBS, both heavy verifies are skipped.
   - `validatePcr0`:
     - asserts `ptrs.pcrs[0]` is non-empty,
     - `pcr0Hash = keccak256(slice(tbs, ptrs.pcrs[0]))`,
     - `require(approvedPcr0[pcr0Hash])`,
     - `require(ptrs.timestamp + MAX_AGE * 1000 >= block.timestamp * 1000)` (`MAX_AGE = 1 hour`, defensive against stale attestation replay).
   - `validateUserData`:
     - `ptrs.userData.length == 32`,
     - recompute the 128-byte preimage from caller-supplied `(pubKeyX, pubKeyY, tee, x25519PubKey)`,
     - `require(sha256(preimage) == ptrs.userData)`.
   - Storage write: `bindings[tee] = { pcr0Hash, keys }`. Requires `tee != 0` and no prior binding (`AlreadyRegistered`).
   - Sends an L1→L2 "mirror" message via the inbox: `sha256ToField(register_signer(address,bytes32,bytes32)(tee, pubKeyX, pubKeyY))` with the constant secret hash so the L2 side can consume it without a per-deposit secret.
   - Emits `TEEAdded(tee, pubKeyX, pubKeyY, x25519PubKey, key, index)`.

Owner can revoke a PCR0 at any time via `setApprovedTeePcr0(pcr0Hash, false)`. Because every TEE-active check is `pcr0 != 0 AND approvedPcr0[pcr0]`, removing a PCR0 instantly disables every binding minted under it without walking the binding map. Bindings themselves are never deleted (preserves auditability and keeps `AlreadyRegistered` correct against any future re-approval).

On L2, anyone calls `consume_signer_registration(tee, pubKeyX, pubKeyY, leafIndex)`. The L2 contract re-derives the content hash, calls `consume_l1_to_l2_message` (the inbox membership proof is implicit in the content hash matching), and writes `approved_signers[poseidon2(pubKeyX, pubKeyY)] = true`. The L2 contract does not nullify or revoke signers — it only ever writes `true`, so a public-data inclusion proof of `value == 1` is sufficient downstream.

### 2.4 Deposit (L1 → L2)

Per deposit, the depositor picks a random `sharedSecret : Fr`, derives a stealth recipient hash, calls `TEEPortal.deposit`, and later (or someone with knowledge of the secret) submits an L2 `claim`.

L1 side (`TEEPortal.deposit(recipientHash, amount, predicateAuth)`):
1. Require initialized & not frozen.
2. `amount ≤ uint128.max` (L2 `claim` takes `u128`).
3. `PREDICATE.verify(msg.sender, predicateAuth)` — pluggable allow-list / KYC / etc; mock returns `true`.
4. Mark usage against the `Caps` rate-limiter:
   - `txAmount ≤ TX_LIMIT`, and
   - `txAmount ≤ available`, where `available = min(cached + (now - lastUpdated) * RATE, GLOBAL_LIMIT)`.
5. `contentHash = sha256ToField(claim(bytes32,uint256)(recipientHash, amount))`.
6. `safeTransferFrom(msg.sender, this, amount)` (pure escrow; fee-on-transfer and rebasing tokens are explicitly unsupported).
7. `INBOX.sendL2Message(L2Actor(l2Bridge, rollupVersion), contentHash, CONSTANT_SECRET_HASH = 0x1f8eff...d2250)`.
8. Emit `Deposit(recipientHash, amount, key, index)`.

`CONSTANT_SECRET_HASH = poseidon2(BRIDGE_CONSTANT_SECRET = Fr.ZERO)` is a protocol-wide constant — there is no per-deposit secret to coordinate. The L2 side passes `BRIDGE_CONSTANT_SECRET = 0` when consuming. The L1 constant is asserted to equal `computeSecretHash(0)` by a TS test (`yarn-project/tee/src/types.test.ts`).

L2 side (`AssertedTokenContract::claim(recipient, amount, sharedSecret, messageLeafIndex)`):
1. `recipientHash = sha256ToField(DOMAIN_MAGIC("OXIDE_BRIDGE_V1\0", 16 bytes) || chain_id(32) || portal(32) || stealth_tag(32))` where `stealth_tag = sha256ToField(sharedSecret || recipient)`.
2. `contentHash = sha256ToField(claim(bytes32,uint256)(recipientHash, amount))` — must equal the L1 hash byte-for-byte (mirror functions in `noir-projects/asserted_token_contract/src/content_hash.nr` and `yarn-project/tee/src/oxide/content_hash.ts` enforce this).
3. `consume_l1_to_l2_message(contentHash, CONSTANT_SECRET, portal, messageLeafIndex)` — Aztec kernel verifies inbox membership and emits a nullifier for the message. Wrong `sharedSecret` ⇒ wrong `contentHash` ⇒ no inbox leaf matches ⇒ revert.
4. `AssertedNote::create(context, amount)` reads two PXE-local capsules:
   - `(seed)` at `ASSERTED_TOKEN::RANDOMNESS_SEED` — single per-contract value the client populates per submission. Combined with a per-call monotonic `note_index` capsule, it deterministically yields `randomness = poseidon2(seed, note_index)`. The `reset_note_index` call at the start of every BatchCall guarantees simulation and real send observe the same randomness sequence.
   - `(signature)` at `poseidon2(ASSERTED_TOKEN::NOTE_SIGNATURE, randomness)` — the TEE-issued Grumpkin signature for *this specific note*, populated by the client only on the real (post-simulation) send. In strict mode (`STRICT_MODE_CAPSULE_SLOT == 1`, set on real sends, omitted on the pre-sim) a missing signature aborts; in non-strict mode it defaults to zero (the simulation pass which is used to collect effects).
5. `deliver_note(...)` inserts the note via the protocol's `do_private_message_delivery` and emits the offchain `InsertionEffect`.

### 2.5 Signing & validating L2 operations (the TEE dance)

Every L2 token operation goes through a two-pass pipeline because the TEE must sign *what is actually about to be sent*, but the client also needs to know what will be sent before it can ask the TEE.

Client side (`@oxide/oxide-client::l2_operations.submit`):

1. **Sim pass**: build `[reset_note_index, ...opCalls]` carrying only the `seedCapsule`; simulate via `wallet.simulateTx`. Capture `anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader` and `offchainEffects`.
2. **Effect collection**: filter `offchainEffects` by the token's address. Parse three effect types: `Nullification` (1, len 13), `Insertion` (2, len 5), `Withdrawal` (3, len 3).
3. **Transient squashing**: a nullification with `creationTxHash == 0` and `metadataStage == PENDING_SAME_PHASE` is paired with the matching insertion (same `owner`, `randomness`, `amount`). Both sides are dropped from the visible effects but the insertion is retained in `squashedTransientNotes` so the client can still attach a dummy signature capsule (the insertion path runs and reads `load_signature` even though the note becomes transient).
4. **Spend hydration**: for each surviving nullification, the client resolves `(creationTxHash, ownerAddressPreimage, masterNullifierSecretKey)` via the per-test/per-deployment `SpendMetadataResolver`, and calls `produceAncestorEffectsHints` to package the creation tx's full effects together with witnesses proving they are ancestors of `anchorBlockHeader`.
5. **Bridge assertions**: for each `claim` op, look up the L1→L2 membership witness via `node.getL1ToL2MessageMembershipWitness(anchorBlockHash, messageKey)` and pin the witness sibling path. For each `withdraw` op, record an `OutboxExit { l1Recipient, amount }`.
6. **Sign**: call `signer.signTokenOperation(operation)`.
7. **Real send**: build `[reset_note_index, ...opCalls, publish_da]` carrying `seedCapsule + strictModeCapsule + per-note signature capsules + dummy capsules for squashed insertions + per-withdraw signature capsules (keyed by `poseidon2(WITHDRAWAL_SIGNATURE, contentHash)`)`. `publish_da` carries the four DA capsules (`teeNotes`, `requiredNullifiers`, `teeMetadata`, `exitMessageHashes`) so the L2 emits the DA-tagged private logs validators replay later. `BatchCall.send` re-executes the same opCalls inside `wallet.sendTx` to produce the private kernel witnesses and proof — there is no explicit second `simulateTx`, and there doesn't need to be: `reset_note_index` + the seed capsule make the second execution produce bit-identical notes/nullifiers/exits, so the TEE-signed `siloedNoteHash`es and `contentHash`es slot into their capsules without reconciliation. The only differences between the two passes are the added capsules (strict mode, real signatures, DA) and the fact that pass 2 actually proves the kernel circuits and submits — pass 1 only traces execution to surface `publicInputs.constants.anchorBlockHeader` and `offchainEffects`.

TEE side (`LocalTeeSigner.signTokenOperation`):

For each `SpendValidationData`:
1. **Owner preimage check** — derive `owner` from `(publicKeys, partialAddress)` and compare to `note.owner`.
2. **`nsk_m` ↔ `npk_m` check** — derive a fresh `npk_m` from `nsk_m * G` and require it equals the master nullifier public key committed in the owner's `CompleteAddress`.
3. **Ancestry check** — proves the spent note's *creation tx* really is an ancestor of the *operation's* anchor block. Three block headers are in play: `anchorBlockHeader` is the operation's own anchor (captured by the client from the sim's `publicInputs.constants`); `txBlockHeader` is the block that contains the creation tx; `previousBlockHeader` is the block immediately before `txBlockHeader`, needed for sponge-blob continuity. `checkAncestorEffectsHints` re-derives the chain: `anchorBlockHeader.hash() == anchorBlockHash` (the hash the rest of the signature is bound to), `txBlockHash ∈ anchorBlockHeader.lastArchive` (or equal, when the creation tx lives in the anchor block itself), `previousBlockHash ∈ archive`, slot comparison fixes "first-in-checkpoint", `previousBlockEndSpongeBlob` either equals `SpongeBlob.init()` (cross-checkpoint) or squeezes to `previousBlockHeader.spongeBlobHash` (same checkpoint), absorbing the creation block's blob data yields `txBlockHeader.spongeBlobHash`, and `blockTxEffects[txIndexInBlock] == creationEffects`. This is what authenticates the creation effects without trusting the rollup proof for that specific block.
4. **Note hash siloing & uniquification** — rebuild `siloedNoteHash`, confirm exactly one `creationEffects.noteHashes[i] == computeUniqueNoteHash(computeNoteHashNonce(firstNullifier, i), siloedNoteHash)`.
5. **Required nullifiers / TEE notes / exit message hashes** in the creation tx — each list extracted from the creation tx's DA-tagged private logs must match: required nullifiers present in `effect.nullifiers`, siloed note hash present exactly once in `teeNotes`, every `exitMessageHashes[i]` present exactly once in `effect.l2ToL1Msgs`. The `exit-message-in-l2ToL1Msgs` check is essential because the outbox tree inherits trust from the rollup circuits, which may be buggy; we independently verify every exit a TEE attested in a creation preimage actually emerged as an L2→L1 message.
6. **Creation TEE signer approval** — extract `(pubKeyX, pubKeyY, anchorBlockHash)` from the creation tx's `TEEMetadata` DA component; require a `PublicDataWitness` at slot `computePublicDataTreeLeafSlot(token, deriveStorageSlotInMap(APPROVED_SIGNERS_SLOT, poseidon2(pubKeyX, pubKeyY)))` with `value == 1`, rooted at the operation's `anchorBlockHeader.state.partial.publicDataTree.root`. This binds the spend to a *specific past* signer that was approved at the operation's anchor (the L2 contract's runtime check binds against PXE head; we additionally bind against the operation anchor so the TEE can verify the approval independently).
7. **Creation anchor block hash check** — either equal to the operation anchor hash, or proven member of the operation anchor's `lastArchive.root` via the supplied witness.
8. **Schnorr verify** — rebuild `TeeSignedData {domain: NOTE, anchorBlockHash, tokenAddress, signedCommitment: siloedNoteHash, requiredNullifiers, teeNotes, exitMessageHashes}`, pad with `Fr.zero()` to `(MAX_NULLIFIERS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_EXITS)`, verify against the creation metadata's pubkey.
9. **Local-dedup** the freshly computed siloed nullifier for the spend.

For each `DepositClaim`:
- Recompute `recipientHash` and the L1→L2 message hash, verify the supplied sibling path roots to `anchorBlockHeader.state.l1ToL2MessageTree.root`, recompute the `claimNullifier` the L2 `claim` will emit (`computeL1ToL2MessageNullifier(l2Bridge, messageHash, BRIDGE_CONSTANT_SECRET)`), and fold it into `requiredNullifiers`. This binds the signature to *which* L1 message the operation will consume.

For each `OutboxExit`:
- Recompute the L2→L1 message hash from `(bridge.l2Bridge, bridge.l1Portal, content = withdraw(address,uint256)(l1Recipient, amount), chainId, rollupVersion)` and fold it into `exitMessageHashes`.

After all per-item checks:
- **Balance invariant**: `Σspent + Σdeposits == Σcreated + Σexits`. Bridges deposit-in and exit-out around the existing transfer balance.
- For each `createdNote`: silo+inner-hash it, dedup, build `TeeSignedData {domain: NOTE, signedCommitment: siloedNoteHash, ...}`, Grumpkin-Schnorr sign with the enclave's keypair.
- For each `exitMessageHash`: build `TeeSignedData {domain: EXIT, signedCommitment: messageHash, ...}` and sign — this same exit sig is later re-bound by the L1 finalize digest.

The two domains (`NOTE = 0`, `EXIT = 1`) plus the `tokenAddress` slot prevent cross-use of signatures between note-creation and exit roles, and across tokens. The shared preimage tail (`requiredNullifiers, teeNotes, exitMessageHashes`) ensures every signature in a single operation commits to the same overall operation shape — swapping any one of these arrays invalidates every signature.

### 2.6 Withdraw initiation (L2)

`AssertedTokenContract::withdraw(from, l1Recipient, amount)`:
1. `from == msg_sender()`.
2. `_subtract_balance(from, amount, INITIAL_TRANSFER_CALL_MAX_NOTES = 2)` — destroys notes paged 2-at-a-time and recurses if it has to spend more. Each destroyed note emits a `NullificationEffect`.
3. If change > 0, deliver a new change note (which the TEE will sign).
4. `contentHash = sha256ToField(withdraw(address,uint256)(l1Recipient, amount))`.
5. `message_portal(portal, contentHash)` — emits the L2→L1 message via the kernel.
6. `publish_withdrawal(context, contentHash, l1Recipient, amount)` — reads the per-withdraw exit signature from `poseidon2(WITHDRAWAL_SIGNATURE, contentHash)` and emits an unencrypted private log: `[noteTag(0), WITHDRAWAL_PUBLISHING_TAG, l1Recipient, amount, sLo, sHi, eLo, eHi]`. This lets a third-party finalizer drive the L1 finalize from just the burn tx hash (no access to the burner's in-memory `WithdrawInitiation`).

### 2.7 Withdraw finalization (L1, normal path)

`TEEPortal.withdraw(recipient, amount, epochNumber, leafIndex, path, checkpointNumber, withdrawalDigest, teeSignature)`:

1. Initialized & not frozen. `!isWithdrawalSpent[withdrawalDigest]`; set `isWithdrawalSpent[withdrawalDigest] = true` (replay guard independent of outbox consumption).
2. Build L2→L1 message: `sender = L2Actor(l2Bridge, rollupVersion)`, `recipient = L1Actor(portal, chainId)`, `content = sha256ToField(withdraw(address,uint256)(recipient, amount))`.
3. `archiveRoot = ROLLUP.archiveAt(checkpointNumber)`. Require non-zero (`UnknownCheckpoint`) and proven (`UnprovenCheckpoint`).
4. Compute `messageHash = sha256ToField(message)`.
5. Rebuild final TEE digest and recover the ECDSA signer:
   ```
   sha256(TEE_SIG_DOMAIN_EXIT_FINALIZED(2) || archiveRoot ||
          withdrawalDigest || messageHash)
   ```
   Require the recovered address is in `$teeBindings` with an approved PCR0 (`_assertTeeActive` reverts as `UnregisteredTEE` or `DisabledTEE`).
6. `OUTBOX.consume(message, epoch, leafIndex, path)` — outbox is the source of truth for membership + leaf nullification; `$isWithdrawalSpent` is only the digest-level replay guard.
7. `UNDERLYING.safeTransfer(recipient, amount)`; emit `WithdrawFromAztec`.

`withdrawalDigest` itself is opaque to L1; it's derived enclave-side as `sha256(creationEffects.txHash || messageHash)` so each (operation, exit) pair has a unique nullifier key. Binding it into the final digest, alongside the `archiveRoot` that contains the operation's anchor and the `messageHash` the outbox witnesses, gives the L1 verifier a single 32-byte commitment that captures everything stable about the withdrawal.

Client-side helper `submitWithdrawal` produces `signFrozenExitFinalization` input by re-running `produceArchivedEffectsHints(node, txHash, archive.root)` (authenticates the burn tx's effects against the archive root) and `fetchSignerApprovalWitness` (proves the TEE signer is approved at the burn block's public data tree). The TEE then re-validates the same structural properties it checked at signing time, plus the archive membership of the operation anchor, before signing the final ECDSA digest.

### 2.8 Freeze (L1 portal)

`TEEPortal.freeze()`:

1. Initialized & not currently frozen.
2. If caller is owner: proceed. Else: require the registry's canonical rollup is no longer `ROLLUP` (`RollupStillCanonical`) — i.e., a new rollup has been deployed and migrated. Anyone may freeze in that case.
3. Snapshot:
   - `freezeCheckpointNumber = ROLLUP.getProvenCheckpointNumber()`,
   - `freezeArchive = ROLLUP.archiveAt(freezeCheckpointNumber)` (non-zero),
   - `freezeEpochNumber = ROLLUP.getEpochForCheckpoint(...)`,
   - `freezeEpochOutHash = ROLLUP.getCheckpoint(...).outHash`.
4. Set `$frozen = true`. From this point all of `deposit`, `withdraw` revert; the only paths out are `withdrawPendingMessage` and `withdrawFrozenNotes`. `freeze` is one-shot.

### 2.9 Withdraw pending message (post-freeze, L1)

For L2→L1 messages whose burn was already proven before the freeze and whose epoch ≤ `freezeEpochNumber`. The signer flow is identical to a normal withdrawal except `signFrozenExitFinalization` uses `freezeArchive` as the archive root, so the TEE's final digest is bound to the captured root.

`TEEPortal.withdrawPendingMessage(recipient, amount, epochNumber, leafIndex, frozenPath, currentPath, withdrawalDigest, teeSignature)`:

1. Initialized & `$frozen`.
2. `epochNumber ≤ freezeEpochNumber` (`EpochAfterFreeze`).
3. Replay guard on `withdrawalDigest`.
4. Build message + messageHash (same as normal `withdraw`).
5. Recover ECDSA signer against `sha256(TEE_SIG_DOMAIN_EXIT_FINALIZED || freezeArchive || withdrawalDigest || messageHash)` and assert active.
6. If `epochNumber == freezeEpochNumber`: require `frozenPath.length == currentPath.length` and verify `MerkleLib.verifyMembership(frozenPath, messageHash, leafIndex, freezeEpochOutHash)` — the same occurrence must be proven against the frozen epoch's out hash too.
7. `OUTBOX.consume(message, epoch, leafIndex, currentPath)` — drives the normal outbox nullifier so replay protection still routes through the live outbox.
8. Transfer + emit.

### 2.10 Frozen-notes forced exit (post-freeze, L1) — L2 notes

The "forced exit" umbrella in this codebase covers two escape routes (this one and 2.10b). The two flavors differ in *what* asset they release — an L2 note here versus an unclaimed L1 deposit in 2.10b — but they share the same threat model (rollup-non-cooperative L1-only withdrawal against the frozen archive), the same TEE/Noir defense-in-depth pattern, and the same `$isForcedExitNullifierSpent` map for replay protection.

This first flavor (the **frozen-notes** path) covers escape for *L2 notes* — funds already claimed on L2 but not yet withdrawn. A user proves their notes existed in the frozen archive and that their nullifiers were not, then withdraws against L1 directly. 2.10b covers the analogous escape for an unclaimed L1 deposit — funds that never made it to L2 before the freeze.

Circuit: `noir-projects/asserted_token_escape_door` (pure noir binary, compiled with `bb write_vk --scheme ultra_honk --oracle_hash keccak`; the Solidity `FrozenNotesEscapeDoorVerifier.HonkVerifier` is auto-generated by `bb write_solidity_verifier --scheme ultra_honk --disable_zk`).

Public inputs (must match `TEEPortal.withdrawFrozenNotes` layout):
```
[chainId, rollupVersion, contractAddress, archiveRoot, amount, l1Recipient,
 n_0, ..., n_{FROZEN_NOTES_EXIT_NULLIFIER_COUNT-1}]
```
`FROZEN_NOTES_EXIT_NULLIFIER_COUNT = 10`. Slots beyond the prover's active note count are zero-padded; the circuit emits 0 for padded slots and the L1 portal treats the zero-padded tail as inactive.

Private inputs: a `BlockHeader` + archive sibling path proving the header is in `archiveRoot`, plus `FROZEN_NOTES_EXIT_NULLIFIER_COUNT` `InputNote`s, each carrying `(amount, randomness, noteNonce, noteMembershipWitness, lowNullifierPreimage, lowNullifierMembershipWitness, owner, publicKeys, partialAddress, nsk_m)`. Owner can differ per note.

For each active note (`amount != 0`):
- Re-derive `owner = AztecAddress::compute(publicKeys, partialAddress)` (must equal `n.owner`), and `nsk_m * G == publicKeys.npk_m` — together these fix which `nhk_app` the prover can compute (no degree of freedom).
- `inner = poseidon2([amount, owner, BALANCES_STORAGE_SLOT = 3, randomness], DOM_SEP__NOTE_HASH)`, `siloed = compute_siloed_note_hash(contract, inner)`, `unique = compute_unique_note_hash(noteNonce, siloed)`.
- `nhk_app = compute_app_siloed_secret_key(nsk_m, contract, DOM_SEP__NHK_M)`, `innerNul = poseidon2([unique, nhk_app], DOM_SEP__NOTE_NULLIFIER)`, `siloedNul = compute_siloed_nullifier(contract, innerNul)`.
- Require `check_membership(unique, witness, header.noteHashTree.root)`, `!lowNullifierPreimage.is_empty()`, and `check_non_membership(siloedNul, ..., header.nullifierTree.root)`.

Active notes contribute their `siloedNul` to the returned array; padded slots return 0. Finally assert `Σamount == public.amount`.

Additionally, the TEE signs a separate final digest for L1 via `signFrozenNotesExitFinalization`. The TEE re-runs the same per-spend validation the normal flow uses (`validateSpends`), verifies the operation anchor block is in `archiveRoot` and asserts the spend nullifiers are non-members at the operation's nullifier tree root, then signs with secp256k1:

```
sha256(TEE_SIG_DOMAIN_FROZEN_NOTES_EXIT(3) || publicInputs[0..15].toBytes())
```

`TEEPortal.withdrawFrozenNotes(recipient, amount, nullifiers, proof, teeSignature)`:

1. Initialized & `$frozen`. `1 ≤ nullifiers.length ≤ 10`.
2. Build `publicInputs[16]` as above; for each provided nullifier `n`: require non-zero, require `!isForcedExitNullifierSpent[n]`, set spent, append into `publicInputs[i+6]`.
3. Recover ECDSA signer against the SHA-256 digest above; require active (`UnregisteredTEE` / `DisabledTEE`).
4. `FROZEN_NOTES_EXIT_VERIFIER.verify(proof, publicInputs)` (`InvalidFrozenNotesExitProof`).
5. Transfer + emit.

`$isForcedExitNullifierSpent` (the umbrella forced-exit map, shared with 2.10b) is independent of any L2 nullifier — this flavor does not nullify the note on L2. If a user runs the frozen-notes escape and the rollup then continues operating, the original L2 note technically remains spendable on L2; the bridge cannot block that without the L2 cooperating. But the L1 nullifier guarantees the L1 portal will not pay out twice.

The TEE signature exists alongside the Noir proof so that, if a bug in the verifier ever let an invalid proof through, the additional ECDSA gate would still prevent an unauthorized withdrawal — and vice-versa, if the TEE were compromised, the Noir proof still independently demands the notes exist and their nullifiers are unspent in the frozen archive. The forced exit routes (this flavor and 2.10b) are the only paths that use the TEE for L1 binding without trusting the rollup or the outbox.

### 2.10b Unclaimed-deposit forced exit (post-freeze, L1) — L1 deposits

Companion to 2.10 for an asymmetric stuck-fund scenario: an L1 `deposit` happened, the L1→L2 message landed in the inbox, but the L2 `claim` was never executed before the portal froze. The funds are sitting in the portal's escrow and the corresponding L1→L2 message is in the inbox tree but its claim nullifier is *not* in the nullifier tree (because the L2 contract never consumed it). 2.10's circuit can't help — it proves an L2 *note* exists and is unnullified, but here the deposit never minted a note. Hence a separate escape route.

Circuit: `noir-projects/unclaimed_deposit_escape_door` (pure noir binary, same toolchain pipeline as 2.10 — `bb write_vk` then `bb write_solidity_verifier` produce the `UnclaimedDepositEscapeDoorVerifier.HonkVerifier`).

Public inputs (must match `TEEPortal.withdrawUnclaimedDeposit` layout):
```
[chainId, rollupVersion, contractAddress, archiveRoot, amount, l1Recipient, siloedNullifier]
```
One deposit per proof — the circuit is deliberately single-msg, mirroring the spec's "1 msg at a time" requirement. `l1Portal` is *not* a public input: the (l1Portal, l2Bridge) pairing is 1-to-1 by construction (each portal initializes a single l2Bridge), so binding `contractAddress = l2Bridge` is sufficient for the L1 verifier; the TEE additionally signs over the digest using its own bound `bridgeContext.l1Portal` when recomputing the expected `siloedNullifier`, which provides the implicit l1_portal binding via the signature path.

Private inputs: `BlockHeader` + archive sibling path proving the header is in `archiveRoot`; `l1Portal: EthAddress`, `sharedSecret: Field`, `l2Recipient: AztecAddress`, `messageLeafIndex: Field` (the original deposit's inputs, needed to recompute the L1→L2 message hash); a `messageMembershipSiblingPath` of height `L1_TO_L2_MSG_TREE_HEIGHT` proving inbox inclusion; a `low_nullifier_preimage` + membership witness proving non-inclusion of the claim nullifier.

Circuit logic:
1. `check_membership(header.hash(), header.block_number(), header_sibling_path, archiveRoot)`.
2. Recompute `recipientHash = sha256ToField(DOMAIN_MAGIC || chain_id || l1Portal || stealth_tag(sharedSecret, l2Recipient))` and `contentHash = sha256ToField(claim(bytes32,uint256)(recipientHash, amount))` — same byte-for-byte formulas the L1 portal hashes at deposit time. The `l1Portal` private input is constrained *implicitly* by what follows: any value other than the actual depositing portal would flip the recomputed message hash and break the membership check.
3. `messageHash = compute_l1_to_l2_message_hash(l1Portal, chainId, contractAddress, rollupVersion, contentHash, compute_secret_hash(CONSTANT_SECRET), messageLeafIndex)`.
4. `check_membership(messageHash, messageLeafIndex, messageMembershipSiblingPath, header.state.l1ToL2MessageTree.root)` — pins the deposit.
5. `innerNullifier = compute_l1_to_l2_message_nullifier(messageHash, CONSTANT_SECRET)`; `siloedNullifier = compute_siloed_nullifier(contractAddress, innerNullifier)` — the exact value the L2 `claim` would have emitted via `consume_l1_to_l2_message`'s push.
6. `check_non_membership(siloedNullifier, low_nullifier_preimage, ..., header.state.partial.nullifier_tree.root)` — fails if the deposit has ever been claimed on L2.
7. Public output: `siloedNullifier` (the seventh public input).

TEE side (`LocalTeeSigner.signUnclaimedDepositExitFinalization`) — defense in depth alongside the proof:
1. Recompute `recipientHash`, `contentHash`, `messageHash` using the signer's bound `bridgeContext.{l1Portal, l1ChainId, l2Bridge, rollupVersion}` (never trusts caller-supplied portal fields — this is what provides the implicit l1_portal binding without putting it in the proof's public input vector).
2. Verify the supplied `messageMembershipWitness` roots to `anchorBlockHeader.state.l1ToL2MessageTree.root`.
3. Compute the same `siloedNullifier` the circuit would and run `validateNullifiersNotInAnchorBlock` against the anchor's nullifier tree root.
4. Verify the anchor block is in `archiveRoot` via `anchorBlockHashMembershipWitness`.
5. Build the seven public inputs in portal order and ECDSA-sign:
   ```
   sha256(TEE_SIG_DOMAIN_UNCLAIMED_DEPOSIT_EXIT(4) || publicInputs[0..6].toBytes())
   ```

`TEEPortal.withdrawUnclaimedDeposit(recipient, amount, siloedNullifier, proof, teeSignature)`:

1. Initialized & `$frozen`. `siloedNullifier != 0` and `!$isForcedExitNullifierSpent[siloedNullifier]`; mark spent before any external call.
2. Build `publicInputs[7]` as above (`$freezeArchive` at index 3).
3. Recover ECDSA signer against `sha256(TEE_SIG_DOMAIN_UNCLAIMED_DEPOSIT_EXIT || publicInputs)`; require `_assertTeeActive`.
4. `UNCLAIMED_DEPOSIT_EXIT_VERIFIER.verify(proof, publicInputs)` (`InvalidUnclaimedDepositExitProof`).
5. `UNDERLYING.safeTransfer(recipient, amount)`; emit `WithdrawFromAztec`.

`$isForcedExitNullifierSpent` is shared with 2.10 for per-nullifier replay protection. It is **not** a cross-route defense: the two routes are structurally mutually exclusive per underlying deposit (a deposit is either claimed on L2 before freeze → only the resulting `AssertedNote` is eligible for the frozen-notes path, or it is unclaimed → only the deposit's claim nullifier is eligible for this path; the same deposit can never traverse both). The two nullifier values are also cryptographically disjoint in their own right — note nullifiers come from `compute_siloed_nullifier(contract, poseidon2_with_separator([uniqueNoteHash, nhk_app], DOM_SEP__NOTE_NULLIFIER))`, deposit-claim nullifiers from `compute_siloed_nullifier(contract, poseidon2_with_separator([messageHash, 0], DOM_SEP__MESSAGE_NULLIFIER))` (different domain separators, different leaves). One shared map is just simpler than two parallel maps.

The L1 portal additionally relies on the same "TEE signature + Noir proof must both verify" pattern as 2.10: a verifier bug doesn't let funds out without the TEE attesting to the same `(amount, l1Recipient, siloedNullifier)` tuple, and a compromised TEE can't drain the portal without the Noir circuit independently certifying the deposit is in the inbox and unclaimed.

### 2.11 Caps (rate-limiting on deposit only)

Token-bucket-style:
- `RATE` (units/sec), `GLOBAL_LIMIT` (bucket cap), `TX_LIMIT` (per-tx cap).
- `getCurrentAvailable() = min(cached + (now - lastUpdated) * RATE, GLOBAL_LIMIT)`.
- `_markUsage(amount)` requires `amount ≤ TX_LIMIT` and `amount ≤ available`, then writes `cachedAvailable = available - amount; lastUpdatedTime = now`.

Withdraws are intentionally uncapped — the caps protect against unbounded escrow drainage on the deposit side only.

---

## 3. Code Architecture



### 3.1 Interactions / data flow at a glance

```
[client]
   │
   │   1) build operation (simulate, collect effects, hydrate)
   ▼
[oxide-client (l2_operations.submit)] ──HPKE──▶ [tee-proxy] ──TCP──▶ [tee-enclave]
   │                                                                       │
   │   2) signer.signTokenOperation(operation)                             │
   │   ◀──────────── (HPKE-sealed response) ───────────────────────────────┘
   │
   │   3) real BatchCall via aztec.js Wallet
   ▼
[Aztec L2 rollup]
   │
   │   4) blocks → archive → prover → outbox commit on L1
   ▼
[L1 TEEPortal] ──claim/withdraw/exit──▶ [L1 ERC20] / [L1 Outbox]
   ▲                                                  ▲
   │         register/freeze/forced exit              │
   └─── scripts/oxide-client (l1_operations) ─────────┘
```

`tee-proxy` is a pure passthrough; the only intelligence on the operator host is "this frame goes to this TCP socket". Inside the enclave, `tee-enclave` runs the same `LocalTeeSigner` the e2e tests run — the local-signer path is the reference implementation for the enclave-side logic.

### 3.2 Boundaries & invariants enforced in code

- **Bridge identity is set once at enclave boot** from env that's baked into PCR0 by the Dockerfile build args (`PORTAL_ADDRESS`, `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS`, `ROLLUP_VERSION`). `LocalTeeSigner.withBridgeContext` is a clone with the same key material, used only by tests/fixtures that generate the signer before the bridge is deployed.
- **Constant bridge secret** lives in three places that must stay in sync: `BRIDGE_CONSTANT_SECRET_HASH = 0x1f8eff…` (TS), the same constant in `TEEPortal.sol::CONSTANT_SECRET_HASH`, and the literal `CONSTANT_SECRET = 0` in `asserted_token_lib/src/content_hash.nr`. The jest test `yarn-project/tee/src/types.test.ts` asserts the hash matches.
- **Shared Noir source of truth — `noir-projects/asserted_token_lib`** — single Nargo `type = "lib"` crate that owns (a) the deposit-side content-hash + stealth-recipient formulas (`compute_stealth_recipient_hash`, `get_claim_content_hash`, `get_register_signer_content_hash`, `get_withdraw_content_hash`, `CONSTANT_SECRET`, `DOMAIN_MAGIC`) and (b) the note-hash / inner-nullifier formulas (`compute_inner_note_hash`, `compute_inner_nullifier`, `BALANCES_STORAGE_SLOT = 3`). Depended on by `asserted_token_contract`, `asserted_token_escape_door`, and `unclaimed_deposit_escape_door`. The contract emits via these helpers, both escape-door circuits recompute via these helpers — drift between contract emissions and circuit recomputes is now impossible at the source level. If a formula has to change, edit the lib; both downstream consumers pick it up on next compile.
- **Storage slot 3** for `balances` lives in `asserted_token_lib::note::BALANCES_STORAGE_SLOT`; **storage slot 4** for `approved_signers` is in the TS signer-approval witness builder. If the L2 storage layout shifts (i.e. the order of fields in `asserted_token_contract::Storage`), the lib constant and the TS slot must move together.
- **`FROZEN_NOTES_EXIT_NULLIFIER_COUNT = 10`** mirrors across the L1 portal, the frozen-notes escape-door circuit (`asserted_token_escape_door`), and the TS frozen-notes client. The L1 portal rejects calls with more than 10 active nullifiers; the circuit hard-codes 10 input slots; padding slots emit 0 nullifiers. The unclaimed-deposit escape (`unclaimed_deposit_escape_door`) is single-msg by design and doesn't share this constant.
- **TEE signing domains** are an append-only allocation; values are bound on both sides (`yarn-project/tee/src/oxide/digest.ts` and `TEEPortal.sol`'s `TEE_SIG_DOMAIN_*` constants). Currently: `NOTE=0`, `EXIT=1`, `EXIT_FINALIZED=2`, `FROZEN_NOTES_EXIT=3` (frozen-notes forced exit), `UNCLAIMED_DEPOSIT_EXIT=4` (unclaimed-deposit forced exit). Reassigning any of these would break signatures already in flight; adding a new escape route should take the next free slot.
- **Shared spent-nullifier map** — `$isForcedExitNullifierSpent` provides per-nullifier replay protection for both the frozen-notes flavor (2.10) and the unclaimed-deposit flavor (2.10b). The two routes are structurally mutually exclusive per underlying deposit (claimed-then-frozen-note-exit vs unclaimed-then-unclaimed-deposit-exit; never both), and the two nullifier values use cryptographically disjoint poseidon domain separators. The shared map isn't a cross-route defense — it's just simpler than maintaining two parallel maps.
- **HPKE suite is RFC9180 mode_base** with DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + ChaCha20-Poly1305. Per-request encapsulation gives per-request forward secrecy; the response uses an HPKE-exported AEAD key unique to that request so a fixed-zero nonce on the single response message is safe.
- **`getAttestation` is the only RPC allowed in plaintext** (RPC dispatcher enforces a whitelist; every `sign*` method requires an encrypted outer frame, and the inner envelope must not be itself encrypted).

---

## 4. Testing and CI

The project does not ship a `.github/` workflow; correctness is enforced via three test layers and the format/lint loops wired into each `bootstrap.sh`.

### 4.1 L1 Solidity tests (`forge test`)

`l1-contracts/test/oxide/` — all extending `TEEPortalBase` which wires up mocks (`MockInbox`, `MockOutbox`, `MockRollup`, `MockRegistry`, `MockProofVerifier`, `MockCertManager`, `MockNitroValidator`, `MockPredicate`):

- `TEEPortal.initialize.t.sol` — one-shot, owner-only, zero-bridge rejection
- `TEEPortal.deposit.t.sol` — predicate, caps, content hash, message emit
- `TEEPortal.freeze.t.sol` — owner / non-canonical fall-through, one-shot
- `TEEPortal.withdraw.t.sol` — happy path + every revert
- `TEEPortal.withdrawPendingMessage.t.sol` — frozen-path equivalence
- `TEEPortal.withdrawFrozenNotes.t.sol` — public-input layout, sig recovery, frozen-notes nullifier replay
- `TEEPortal.registerTee.t.sol` — PCR0 allowlist, user_data mismatch, stale attestation, already-registered, full happy path against the mock Nitro pipeline
- `TEEPortal.registerTee.realNitro.t.sol` — runs the real `CertManager`/`NitroValidator` (oxide-forked Jacobian ECDSA) against a captured production COSE attestation (`fixtures/sample_attestation/attestation.cose`); asserts structural parse + exercises `registerTee` to the `InvalidTEERegistrationUserData` revert (the fixture's keys differ from our test ones, so user_data must mismatch — but everything ahead of user_data is real)
- `Caps.t.sol` — token-bucket math
- `lib/ECDSA384Bench.t.sol` — gas benchmark for the Jacobian fork

Fixtures live under `test/oxide/fixtures/`:
- `sample_attestation/` — a real production COSE doc + cabundle pulled from a deployed enclave (`rpc_result.json`, `payload.json`, `attestation.cose`, full cabundle in DER + PEM).
- `test_attestation/` — synthetic chain produced by `yarn-project/tee-attestation/src/fixtures/gen_test_attestation.ts`.

### 4.2 TS end-to-end (`jest`)

`yarn-project/end-to-end-oxide/` — two test suites that boot a real anvil
+ a real Aztec sandbox via `@aztec/end-to-end::setup`, deploy a fresh L1 contract set + a fresh L2 contract per test via `BridgeFactory.deployBridge`, generate a synthetic Nitro attestation pinned to the freshly-generated TEE keys, stage every CA cert and the COSE verify, register the TEE on L1, consume the L1→L2 message on L2, and exercise the full lifecycle.

- `e2e_oxide_bridge.test.ts` — depositor→claim→transfer→withdraw, in three scenarios:
  - normal withdraw (proven, outbox-witness-driven)
  - freeze-after-burn + `withdrawPendingMessage`
  - freeze-after-transfer + frozen-notes forced exit via `withdrawFrozenNotes` with a *real* escape-door proof (uses `@oxide/escape-door-proof` to invoke `@aztec/noir-noir_js::Noir.execute` + `@aztec/bb.js::UltraHonkBackend`) Plus single-tx "multi-operation" cases (claim+transfer in one tx that squash a transient pair, multi-claim, etc.) and a third-party finalizer case that uses only the burn tx hash.
- `e2e_oxide_escape.test.ts` — focused frozen-notes escape-door scenarios (cross-bridge proof binding, multi-owner exits, drained-note filtering, etc.).

Jest runs with `--runInBand --forceExit --testTimeout=300000` to avoid cross-test rollup state contention.

### 4.3 TS unit tests

- `yarn-project/tee/src/types.test.ts` — asserts `computeSecretHash(BRIDGE_CONSTANT_SECRET) == BRIDGE_CONSTANT_SECRET_HASH` (the cross-language constant).
- `yarn-project/tee-attestation/src/{attestation_tbs,verify_tee_attestation,nitro_attestation/verify_nitro_attestation}.test.ts` — COSE parsing, full Nitro chain verify against fixtures, leaf-cert / root-cert mismatches.

### 4.4 Formatting / linting

Each `bootstrap.sh` exposes a `format` (and `format --check`) target that fans out to the right tool:

| Subdir          | Formatter   | Linter   |
| --------------- | ----------- | -------- |
| `noir-projects` | `nargo fmt` | —        |
| `l1-contracts`  | `forge fmt` | (forge)  |
| `yarn-project`  | `prettier`  | `eslint` |

The top-level `./bootstrap.sh format --check` chains all three for CI-shaped checks. No GitHub Actions are committed in-tree; CI invocation is expected to wrap these directly.

---

## 5. IaC & Release Management

### 5.1 EIF build pipeline

`enclave/build.sh`:
1. Compute `SOURCE_HASH = sha256(sorted_sha256sum(yarn-project/tee/src + yarn-project/tee-enclave/src + enclave/) || bridge-context tuple)`. Bridge context is folded into the hash so a different deployment gets a different Docker layer hash even if source is byte-identical.
2. `docker build --build-arg PORTAL_ADDRESS=… --build-arg L1_CHAIN_ID=… --build-arg L2_TOKEN_ADDRESS=… --build-arg ROLLUP_VERSION=…`. Bridge args become `ENV` in the image — they end up inside PCR0 because the EIF captures the image's full FS state. Distinct bridges *require* distinct EIFs.
3. If `nitro-cli` exists, `nitro-cli build-enclave` → `oxide-tee.eif` and capture measurements (`PCR0`/`PCR1`/`PCR2`) in `measurements.json`.

Dockerfile structure:
- **Stage 1 (`builder`, node:24-slim)**: corepack-pin yarn 4.5.2, copy the workspace skeleton + only `@oxide/tee` and `@oxide/tee-enclave` source, `yarn install --immutable`, `yarn workspace @oxide/tee build`, `yarn workspace @oxide/tee-enclave build`, then `yarn workspaces focus @oxide/tee @oxide/tee-enclave --production` to prune dev deps and other workspaces' deps. Anti-pattern: no `@aztec/*` source ever lands in another workspace.
- **Stage 2 (`runtime`, node:24-slim)**: `socat + iproute2`, build `nsm-attest` from `/tmp/nsm-attest.c` with `-static`, pre-download the Barretenberg CRS (`bn254_g1.dat` 128 bytes, `bn254_g2.dat` full, `grumpkin_g1.flat.dat` full ~4MB) so bb.js WASM has zero outbound network at runtime, delete the bb-native binary + NAPI stub so bb.js falls through to WASM (the native binary requires libs not present in slim and would crash mid-request), copy pruned `node_modules` and the two compiled workspaces from builder, set `HARDWARE_CONCURRENCY=1`, `OXIDE_TEE_LISTEN_PORT=5001`, `OXIDE_TEE_VSOCK_LISTEN_PORT=5000`, declare bridge ARG/ENV, copy `start.sh`. `CMD ["/app/start.sh"]`.

`enclave/start.sh` runs in the enclave: `ip addr add 127.0.0.1/8 dev lo; ip link set lo up; socat VSOCK-LISTEN:5000,fork,reuseaddr TCP:127.0.0.1:5001 & exec node /app/yarn-project/tee-enclave/dest/main.js`.

`enclave/nsm-attest.c` is a static C binary that:
- reads `user_data` from stdin (raw bytes),
- builds a minimal CBOR request `{"Attestation": {"user_data": <bytes>, "nonce": null, "public_key": null}}`,
- ioctls it via `_IOWR(0x0A, 0, struct nsm_message)` on `/dev/nsm`,
- decodes the response CBOR `{"Attestation": {"document": <bytes>}}` and writes the COSE_Sign1 doc to stdout.

### 5.2 Host (EC2) provisioning

`enclave/aws/stack.yaml` (CloudFormation):
- AL2023 + nitro-enclaves-cli + Docker + Node 24 (for the proxy) + socat
  + jq, installed via UserData.
- Allocator pre-configured for 2 vCPU / 4 GiB (matching the enclave systemd unit; Nitro requires enclave RAM ≥ ~4× image size, ~666 MB image ⇒ 4 GiB is ~6×).
- Default instance: `c5.xlarge` (4 vCPU / 8 GiB; 2 vCPU / 4 GiB left for the host).
- Elastic IP attached so the address survives stop/start.
- `ec2-user` in `ne` and `docker` groups; SSM-Managed-Instance IAM role for fallback access via `aws ssm start-session`.
- Empty paths `/var/lib/oxide-tee` (EIF + measurements) and `/opt/oxide-tee-proxy` (proxy bundle) pre-created.

The host never installs yarn or any `@aztec/*` deps. The proxy is pure Node-stdlib (`http`, `net`).

### 5.3 Deploy / iterate

`enclave/aws/deploy.sh` (~190 lines, 7 phases):

1. Build the Docker image locally (`enclave/build.sh`).
2. `yarn workspace @oxide/tee-proxy build`.
3. Tar `tee-proxy/dest + tee-proxy/package.json`.
4. SSH to EC2: stop the three units, stop the allocator, force-clear hugepages (`for f in /sys/.../nr_hugepages; do echo 0 > $f; done`) so the next allocator boot gets fresh contiguous pages.
5. `docker save … | ssh … | sudo docker load`; SCP the proxy tarball and the three systemd units to `/tmp/`.
6. SSH to EC2: extract proxy bundle, write per-unit `/etc/default/*` env files, install the unit files, `daemon-reload`, `enable`, and `nitro-cli build-enclave --docker-uri … --output-file /var/lib/oxide-tee/oxide-tee.eif`. Echo `PCR0` from the captured `measurements.json` so the operator can publish it.
7. Detached `nohup reboot`; poll SSH, then `curl http://localhost:8080/health`.

A reboot is *required* (not just a service restart) because the 4 GiB contiguous hugepage reservation only reliably succeeds against a freshly boot-defragmented memory pool.

Three systemd units (boot-ordered):
- `oxide-tee-enclave.service` — `nitro-cli run-enclave --eif-path /var/lib/oxide-tee/oxide-tee.eif --cpu-count 2 --memory 4096 --enclave-cid 16 --attach-console`. `Restart=on-failure RestartSec=30s`. Pre-stop: `terminate-enclave --all`.
- `oxide-tee-vsock-bridge.service` — `socat TCP-LISTEN:5001,reuseaddr,fork VSOCK-CONNECT:16:5000`. After + Wants the enclave service. Node lacks AF_VSOCK, so this is the only thing on the host that talks VSOCK.
- `oxide-tee-proxy.service` — `node /opt/oxide-tee-proxy/dest/proxy.js`. After + Wants `network-online.target` and the vsock bridge. HTTP→TCP-loopback only; sees only ciphertext.

### 5.4 Bridge contract deployment

`yarn workspace @oxide/scripts deploy:bridge` (read from `scripts/.env`):
1. Provision a local TEE cert chain (or reuse on-disk) via `generateTestCertChain` / `loadCertChainFromDir`. Generated once, persisted under `OXIDE_TEE_LOCAL_CERTS_DIR`.
2. L1 deploys (Sepolia or any chain): `TestERC20`, `TestCertManager` bound to the local cert chain root, `NitroValidator` (real, oxide-forked), `MockPredicate(true)`, `FrozenNotesEscapeDoorVerifier`, `UnclaimedDepositEscapeDoorVerifier`, `TEEPortal`.
3. L2 deploys: `AssertedTokenContract` bound to `portal.address`.
4. `portal.initialize(l2Token.address.toField())`.

Outputs the env vars the rest of the scripts read (`TOKEN_ADDRESS`, `PORTAL_ADDRESS`, `L2_TOKEN_ADDRESS`, etc.).

### 5.5 Enclave registration

`yarn workspace @oxide/scripts deploy:register-enclave`:
1. `RemoteTeeSigner.getAttestation(url)` over the proxy.
2. Archive the COSE doc + computed `user_data` for off-chain audit (`.attestations/<timestamp>-<eth>.cose` + `.expected_user_data.bin`).
3. `setApprovedTeePcr0(keccak256(pcr0), true)`.
4. For each cabundle CA, `verifyTeeCACert(cert, parentCertHash)` — `getCertStagingEntries(attestation)` skips the already-pinned root.
5. `verifyTeeClientCert(leafCert, parentCertHash)`.
6. `verifyTeeAttestationHash(tbs)`; `verifyTeeAttestationSig(tbsKeccak, sig, leafCertHash)`.
7. `registerTee(tbs, sig, pubKeyX, pubKeyY, eth, x25519)` — re-simulates on revert against the receipt's block so viem can decode the custom error name. Pulls the `TEEAdded` event for `(messageKey, leafIndex)`.
8. `waitForL1ToL2MessageReady(node, messageKey)`.
9. On L2: `consume_signer_registration(eth, pubKeyX, pubKeyY, leafIndex)` (sponsored fee).

### 5.6 Operational considerations

- **Revoking an enclave**: owner calls `setApprovedTeePcr0(pcr0Hash, false)`. Every existing binding under that PCR0 immediately becomes inactive (`isTeeActive` returns false; every `_assertTeeActive` call reverts as `DisabledTEE`). Bindings stay in storage; the audit trail is preserved.
- **Rotating the enclave key**: rebuild + redeploy a new EIF (new PCR0 measurement). Owner approves the new PCR0, registers the new enclave, optionally revokes the old PCR0. Distinct PCR0 ⇒ distinct binding ⇒ no key continuity between rotations.
- **Bridge migration**: a new `ROLLUP` deployed via the registry becomes the canonical rollup; the existing `TEEPortal` instance loses its `RollupStillCanonical` guard and anyone can call `freeze()`. The recovery paths (pending message + the two forced-exit flavors — frozen-notes for L2 notes, unclaimed-deposit for stuck deposits) drain whatever is still in escrow; a fresh portal is then deployed against the new rollup.
- **Fee-on-transfer / rebasing tokens**: explicitly unsupported. The bridge commits to an exact `amount` in the L2 claim hash, so the escrowed balance must move by *exactly* that amount.
- **Per-tx gas budget under EIP-7883 (Osaka)**: see §2.3. The staging pipeline is what makes `registerTee` fit; both the Jacobian ECDSA fork and the SHA-384/COSE split are mandatory under Osaka, optional under Cancun.
