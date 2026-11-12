# Recovery check coverage

The augmented `circuits/recovery_fallback` variant supports one occupied note with fallback authorization. It uses the full bounded historical creation evidence. Passkey recovery remains missing. The compatible fallback browser proof passes the corrected recursive wrapper. All 45 local wrapper checks pass. Full service latency testing was stopped at the user request; its partial HTTP record is not a completed benchmark. `INITIAL_COVERAGE.md` preserves the earlier compatibility-only status.

| Predicate | Existing BB refund | Augmented fallback ProveKit variant | Evidence |
| --- | --- | --- | --- |
| Frozen tip and previous archive | Checked | Checked | Prior frozen-state fixture; header and archive hashes |
| Owner, instance, NHK and public keys | Checked | Checked | Same field encodings and Grumpkin relations; wrong-owner/NHK state tests |
| Note membership, amount and ownership | Checked | Checked, one occupied note | Positive fixture and amount/path negatives in state suite |
| Nullifier derivation and unspentness | Checked | Checked | Strict low-leaf bounds, nonempty low leaf, membership; spent fixture |
| Fallback authorization | Checked | Checked | Schnorr relation, public-key hash and executor/payload commitment |
| Passkey authorization | Checked | Not implemented | P-256 primitive proofs pass; WebAuthn/account integration absent |
| Authenticated creation block/effects | Absent | Checked | Tip equality or ancestor membership, category hashes, transaction membership |
| Unique creation-note derivation | Absent | Checked | Exactly one matching candidate from first nullifier and note index |
| DA extraction, ordering and padding | Absent | Checked | Full log/packed-log linkage, token-siloed tags, counts and zero padding |
| Exactly one metadata record | Absent | Checked | Missing and duplicate metadata fixtures |
| Exactly one matching TEE note | Absent | Checked | Duplicate TEE-note fixture |
| Required creation nullifiers | Absent | Checked | Missing-required fixture |
| Withdrawal messages | Absent | Checked | Missing-withdrawal fixture |
| Historical signer registration | Absent | Checked | SHA encodings and message-tree membership; registry fixed to 7 |
| Historical signature anchor | Absent | Checked | Tip equality or previous-archive membership; wrong-anchor fixture |
| Historical signature | Absent | Checked | secp256k1 library, canonical scalars/key, low-S; invalid-signature fixture |
| Fresh enclave signature | Production flow requires it outside this circuit | Not required by this variant | Historical evidence is reused; no signing-key input |
| Public claim | 28 fields | Same 28 fields | All 28 mutations tested against the inner proof and rejected by the actual outer pairing verifier |
| Nullifier padding | Capacity 20 | One nonzero output plus 19 zeros | Output slots remain unchanged |
| Batch duplicate checks | Checked | One-note variant only | Capacities 5/20 deferred |
| Payment, replay, executor failure | Existing production flow | Out of revised scope | No new Solidity harness |

The historical predicate reference is `../gnark-recovery/internal/recovery/creation.go`, together with the enclave creation-effects, spend-evidence, DA, registration, and anchor checks inspected in the initial spike. The new Noir circuit has no new unconstrained helper. Imported big-number/curve libraries use hints with constrained checks; an audit of those checks remains required.

Protocol bounds are 64 note hashes, 64 nullifiers, eight withdrawals, 64 logs × 16 fields, 1088 packed-log slots, depth-13 transaction paths, depth-30 archive paths, depth-42 note/nullifier paths, and depth-36 registration paths. Normal, ancestor, and near-limit fallback positives are paired with ten negative recovery fixtures. The tests compare against saved enclave acceptance labels; they do not rerun the enclave. The initial base fixture records its accepted status in its purpose field. The fixture files were not modified.

`results/recovery-checks.json`, `results/mavros-checks.json`, `results/ecdsa-comparison.json`, and `results/wrapper-checks.json` contain the actual check outcomes. The historical `results/wrapper-checks.json` covers a synthetic square statement only: valid local verification, unknown circuit, mismatched claim, witness-field rejection, caller-URL rejection, bad proof fields, duplicate JSON keys, wrong key pin, malformed response, substituted response claim, corrupt proof, service failure, and a second proof with the same outer key. Those historical checks are separate from the 45 local recovery-wrapper checks. The recovery suite tests all 28 fields and valid alternate keys. Neither suite is a soundness audit.

Shared components include Noir frontend/compiler code, application hash/field encodings, library code and some witness machinery. ProveKit-specific R1CS lowering and proving, Mavros lowering/VM, BB lowering/proving, the recursive verifier, and Groth16 each add separate implementation surfaces. A shared statement bug can survive both proofs. Snapshot and artifact availability are shared liveness assumptions. No security-improvement percentage or full implementation independence is claimed.

## Recursive binding review

The compatibility build uses the same recovery source and ACIR with a matched older hiding protocol. All 42 recovery checks pass on that backend. The wrapper fixes the R1CS matrices, protocol/session identifiers, public-input count, and WHIR configuration in the compiled circuit. Its single public input is a constrained commitment to the ordered 28-field claim. The local deployment manifest pins the public statement and keys; operational binary hashes are checked separately so compatible operators can use another build.

The upstream verifier had three domain parameters per WHIR instance as witness fields and used a different PoW threshold calculation from native verification. The corrected overlay makes the domain values constants, checks the exact exported thresholds, validates the NTT generator, and fails closed for unsupported nonzero sumcheck-PoW settings. The selected native configuration has those sumcheck PoW steps disabled. Tests check the constant/witness distinction, changed domains, supported/unsupported parameters, threshold boundaries, nonce range, and a real Groth16 proof of the native hash result. The first large setup was stopped and is not an accepted result.

The matrix rewrite is tested against the original formulas and independent field calculations: 12 positive assignments and 396 changed-output rejections cover normal, folded, split, and folded-split evaluations. Tests cover separate row challenges, repeated or negative coefficients, empty matrices, and disabled split branches. This is an encoding change with fresh keys, not removal of a verifier check.

`check-recovery-wrapper.py` checks all 28 changed commitments through actual Groth16 verification. Its 45 local checks also cover another inner key and outer key, changed circuits/claims, malformed and padded responses, witness fields, caller URLs, and service failure. The results are recorded separately from the historical square-wrapper tests. A partial HTTP check observed 503 for a concurrent request. The logger emits metadata only; the optional second-proof HTTP wrapping and full service latency test remain deferred. These tests do not replace an audit of the full recursive verifier or its libraries.
