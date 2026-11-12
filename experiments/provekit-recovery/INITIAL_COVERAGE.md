# Recovery check coverage

**No complete ProveKit recovery circuit was produced.** The compatibility gates failed. The table distinguishes existing checks from required additions; it is not a claim that those additions were tested. The existing BB circuit is an incomplete recovery statement when no fresh TEE signature is required.

## Statement

| Predicate | Existing BB refund circuit | Required augmented ProveKit path | Reference / result here |
| --- | --- | --- | --- |
| Frozen tip and archive | Checked | Same checks | `refund_lib/src/frozen_tip.nr`; unchanged artifact cannot lower |
| Owner, account instance, NHK and public keys | Checked | Reuse | `frozen_notes_refund`, `oxide_lib/account_address`; scalar multiplication / curve-add blockers |
| Note membership and amount | Checked | Reuse with the same note hashes and amount bounds | `oxide_token_lib/note.nr`; not proved in ProveKit |
| Nullifier derivation and nonmembership | Checked | Reuse, including nonempty low leaf and strict bounds | Frozen-note main; not proved in ProveKit |
| Passkey authorization | Checked | Preserve WebAuthn, account/passkey-set and payload checks | `refund_lib/migration_signature`, `oxide_lib/webauthn`; ECDSA lowering absent |
| Fallback authorization | Checked | Preserve Schnorr and account binding | Same library; embedded-curve operations blocked |
| Creation block and authenticated effects | Absent | Tip equality or previous-archive membership, category hashes, tagged tx leaf and variable-depth path | Enclave `verify_and_decode_tx_effects.ts`, Go `internal/recovery/creation.go`; not implemented |
| Unique note derivation | Absent | Derive every candidate from first tx nullifier and index; require exactly one matching note | Enclave spend validation and Go creation circuit; not implemented |
| DA extraction and padding | Absent | Match token-siloed tags, emitted lengths, authenticated zero padding, packed order, array lengths, and exactly one metadata record | `oxide-lib-tee/da_extractors.ts`, Go creation circuit; not implemented |
| TEE note list | Absent | Require the note's siloed hash exactly once | Same references; not implemented |
| Creation nullifiers | Absent | Each required nullifier must occur in authenticated effects | Enclave spend validation; not implemented |
| Withdrawal messages | Absent | Each attested withdrawal must occur in authenticated effects | Enclave spend validation; not implemented |
| Historical signer registration | Absent | Recompute registration content/message with chain, version, fixed registry and key; verify message-tree membership | Enclave registration validation, Go creation circuit; not implemented |
| Historical signature anchor | Absent | Frozen tip equality or prior-archive membership | Enclave spend-anchor validation; not implemented |
| Historical signature | Absent | Verify canonical secp256k1 key and low-S signature over the note, deployment, anchor, and complete ordered bounded lists | Enclave note digest and signature checks; not implemented |
| Batch/padding | BB capacity stays 20; inactive amounts emit zero nullifiers | Capacities 1/5/20 must preserve 20 output fields and reject duplicate active notes | Prior fixtures inventoried; ProveKit occupancy/capacity not measured |
| Full 28-field claim binding | BB proof exposes the existing layout | Same layout must reach recursive verification and L1 | Smoke has only one public field; no 28-field wrapper test passed |

The intended augmented path retains 64 note hashes, 64 nullifiers, eight withdrawal messages, 64 private logs of at most 16 fields, and the prior depth-13 transaction-path bound for the pinned protocol. Keep the existing note, nullifier, archive, and registration tree heights. These are required bounds, not a smaller measured circuit. Any change to the protocol must recheck the depth bound. Both authorization modes and all accepted evidence must remain supported; separate variants must be measured separately.

## Correctness cases

`fixtures/recovery-fixture-manifest.json` records hashes and existing enclave reference results for the previous fixture set. No fixture was weakened or regenerated. Normal, ancestor, and protocol-limit positives exist for both authorization modes. Negative categories include missing required nullifiers, missing withdrawals, duplicate unique-note derivation, duplicate TEE notes, duplicate/missing metadata, invalid signature, unregistered signer, wrong anchor, and spent note. **These are reference fixtures, not new ProveKit test passes.**

| Requested test group | New evidence |
| --- | --- |
| CPU WASM proof and local verify | Five successful square proofs after one preserved module-load failure |
| Altered public input, malformed or truncated inner proof | All rejected locally in each square run |
| Native verification of saved browser proof | Rejected at sumcheck; unresolved cross-runtime failure |
| Native control | Generates and verifies natively; still fails Go wrapping |
| Actual recursive proof / Solidity verification | Failed before a recursive circuit or key was built |
| Both owner modes without fresh TEE signature | Not run; only prior gnark evidence exists |
| Wrong ownership, amount, spent/duplicate notes, historical signature/registration/anchor/conditions | Not run in ProveKit |
| Positive witnesses for each recovery rejection | Prior paired reference fixtures inventoried; not executed in ProveKit |
| Every public field through recursion | Not run |
| Wrong inner circuit/key, wrong wrapper key, BB/ProveKit claim mismatch | Not run |
| Either verifier rejects payment | Not run; no payment harness was built |
| Replay, cross-deployment, chain binding, amount bounds, padding, executor failure and rollback | Not run; prior harness is unchanged |
| Differential enclave checks and independent hash/encoding vectors | Reference code inspected; no new complete-statement differential result |
| Service request/log privacy and malformed/substituted responses | No service exists; browser smoke observed only body-free static GET requests |
| Service failure and local wrapper verification | Wrapper CLI fails before proving; no submission occurs |

## Delegation and binding requirements

A compatible service must accept only a circuit identifier, hiding inner proof, and canonical public claim. Circuit definitions, verifier/proving keys, protocol parameters, layout, and registry must come from a local allowlist fixed during setup. It must not accept caller artifact URLs or application witness data. Its wrapper witness can include transcript openings and verifier hints derived from the proof; these are different from application witness-generation intermediates. Inspect that distinction for the exact supported protocol version.

At the tested v1 revision, the outer circuit marks the transcript public and leaves `PublicInputs.Values` as private witness values. It is not a drop-in verifier for the 28-field harness. Main has a single public commitment to the inner inputs, but its exporter is disabled. A working integration must either expose every field or constrain a complete, canonical commitment that L1 computes from the one shared claim. Pin the circuit matrices, key, protocol/session identifiers, layout and registry in the setup; caller-selected metadata is insufficient. Test every field independently and test substituted circuits and keys.

The intended L1 claim is chain ID, rollup version, portal, L2 token, frozen archive root, amount, executor, SHA-256-to-field payload hash, and 20 refund nullifiers. Construct it once for both verifiers. Bind the registry outside this layout as a circuit/deployment constant and check it during assembly. Frozen roots remain public. Share replay protection across refund paths and roll back nullifier marks if either proof or execution fails. None of these new payment properties has been demonstrated by this spike.

## Shared trust and remaining paths

| Component | Relationship in the proposed architecture |
| --- | --- |
| Noir recovery source and imported libraries | Shared logic; a shared missing constraint can survive both proofs |
| Noir frontend/compiler and ACIR | Shared compiler surface; beta.26/rc.3 compatibility is incomplete |
| ACVM and input assembly | Potentially shared witness machinery; private data remains on the client |
| BB lowering, proving and verification | BB-specific implementation |
| ProveKit lowering, proving and verification | ProveKit-specific implementation; inspected pins have blockers |
| Recursive verifier | Additional required verification code; currently incompatible |
| Groth16 ceremony and keys | Additional setup and key-binding trust; no setup ran here |
| Solidity adapter, escrow and claim construction | Shared payment and encoding boundary; no new harness exists |
| Snapshots, evidence and artifacts | Shared correctness and availability assumptions |
| Wrapper operator | Need not be trusted for validity or witness privacy if the completed protocol is sound and hiding; can still deny service |

Deposit refunds, other outflows, timeout activation, snapshot/evidence retention, artifact distribution, production setup and audit remain as listed in [REPORT.md](REPORT.md). No engineering design document changed because production behavior and guarantees did not change.
