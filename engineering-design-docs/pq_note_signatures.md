# Post-quantum note signatures (proposal, not built)

Status: proposal for plan ID C2 (OX-2640). Nothing in this document is built. Read [oxide.md](./oxide.md#transfer) first for today's note signatures.

## Contents

- [Problem](#problem)
- [Proposal](#proposal)
- [What the signature signs](#what-the-signature-signs)
- [Where the signature travels](#where-the-signature-travels)
- [How a verifier checks a note](#how-a-verifier-checks-a-note)
- [Withdrawal initiation signatures](#withdrawal-initiation-signatures)
- [Measurements](#measurements)
- [Security claim](#security-claim)
- [Privacy](#privacy)
- [Migration size](#migration-size)
- [Rejected options](#rejected-options)
- [Open questions](#open-questions)

## Problem

Today the enclave signs each created note and each withdrawal with secp256k1, about 128-bit classical security. The note signature lives inside the note. aztec-nr v6 allows 8 packed fields per note, and the note uses 6: the amount, the randomness, and 4 signature fields.

No post-quantum signature fits in the 2 free fields. LMS with SHA-256/192, h=20, w=4 (the scheme of track B) has a 1,740-byte signature, about 57 fields. ML-DSA-44 needs about 79 fields, and Falcon-512 about 22.

## Proposal

- The enclave signs each **tx** once with its LMS key, not each note and each withdrawal.
- The signature travels as one more DA component of the tx, in 4 private logs, outside the note.
- The note drops its signature fields. It keeps the amount and the randomness.
- The enclave uses one LMS key for L1 signatures (track B) and note signatures. The registry registers it under both roles, so the budget counter and the leaf-reuse guards of B2 cover both uses.

## What the signature signs

The enclave signs one message per tx: the encoded bytes of the data that each per-note signature covers today, except the commitment that varies:

```
domain = TX || anchorBlockHash || tokenAddress || l1Portal || teeRegistry
  || requiredNullifiers || teeNotes || withdrawalMessageHashes
```

Each list carries its length. The enclave signs these bytes directly with LMS, with no Poseidon2 pre-hash. LMS hashes the message with a fresh random value `C` for each signature, so an attacker cannot prepare a collision in advance.

This one signature gives each note the same guarantee as today's per-note signature. Today each note signature already commits to the whole `teeNotes` and `withdrawalMessageHashes` lists, so a valid note signature already implies the validity of the whole operation. A verifier still checks that the note's siloed hash is in `teeNotes`. That check is in today's code.

The `domain` byte gets a new value, so a per-tx signature cannot replay as an L1 signature from track B, and the reverse is also true.

## Where the signature travels

The sender's contract call emits the signature as a fifth DA component, next to the four that exist today: TEE notes, required nullifiers, withdrawal message hashes, and metadata. The sender loads it from a capsule, the same way that today it loads the per-note signatures.

- 1,740 bytes, packed 31 bytes per field: 57 fields.
- A DA component log has a tag and 15 payload fields: 4 logs (15 + 15 + 15 + 12).
- The metadata component carries the LMS public key (48 bytes, 2 fields) in place of the 4 secp256k1 key fields.

The signature is not secret, so it does not need encryption. The DA components are already plain logs.

## How a verifier checks a note

The recipient's PXE checks a note in `validate_note`. It already fetches the tx effect and reads the four DA components. It adds these steps:

1. Read the signature component. A missing or malformed component rejects the note.
2. Check the signer registration as today. The L1→L2 registration message commits to the note-signing key, as F0 defines.
3. Run an unconstrained LMS verify over the encoded data.

A PXE that gets two notes from one tx can verify the signature once.

An enclave that later spends a note does the same check in TypeScript, with the verifier from B2.

## Withdrawal initiation signatures

Today the enclave returns one withdrawal signature per withdrawal. The client stores it and gives it back at finalization. With this proposal, the tx signature covers each withdrawal in `withdrawalMessageHashes`. At finalization the enclave reads the signature from the tx effect that it already verifies against the archive root. The client stores nothing, and the withdrawal recovery data loses its signature field.

## Measurements

| Quantity                                                                 | Value                                                                          | Source                                                                                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| LMS signature                                                            | 1,740 bytes, 57 fields                                                         | measured (B1, B2)                                                                                                           |
| Extra private logs per tx                                                | 4                                                                              | computed                                                                                                                    |
| Extra DA per tx                                                          | 65 fields (57 payload + 4 tags + 4 length fields) = 2,080 bytes = 2,080 DA gas | computed from v6 `DA_GAS_PER_FIELD` = 32 and the `emittedLength + 1` fields per log in `Tx.getPrivateTxEffectsSizeInFields` |
| Extra L2 gas per tx                                                      | 4 × 2,500 = 10,000                                                             | v6 `L2_GAS_PER_PRIVATE_LOG`                                                                                                 |
| Note fields freed                                                        | 4 of 8                                                                         | `AssertedNote`                                                                                                              |
| LMS verify, Brillig, native `nargo execute`                              | 38 ms                                                                          | measured, spike `lms_bench`, 32-byte message                                                                                |
| LMS verify, Brillig in the WASM ACVM that the PXE uses (`noir_js` 6.0.0) | 48–50 ms                                                                       | measured, same program                                                                                                      |
| Extra hashing for a full-size message (about 4.6 KB)                     | about 72 more SHA-256 blocks, about +10%                                       | estimate                                                                                                                    |
| Enclave LMS sign                                                         | 0.3 ms                                                                         | measured (B2)                                                                                                               |
| Enclave LMS verify (TypeScript)                                          | well under 1 ms                                                                | estimate from the same chain code                                                                                           |
| Budget leaves per transfer with 2 created notes                          | 1 (today 2)                                                                    | computed                                                                                                                    |

The PXE timings come from a Ryzen 9 3900X. A browser wallet runs the same WASM, usually on a slower CPU.

For comparison, the BLS12-381 spike measured about 16 s for one verify in native Brillig.

## Security claim

- Note signatures reach tier 2 (post-quantum) and tier 1 (about 192-bit classical), from the LMS key.
- The signed data contains Aztec commitments: Poseidon2 note hashes, nullifiers, and the anchor block hash. They keep Aztec's strength. A quantum attacker who breaks Aztec's primitives does not need to forge an enclave signature.
- The AWS Nitro attestation that registers the key is P-384. It reaches tier 1, not tier 2. A quantum forger could register their own enclave key and sign anything.
- One key serves L1 and notes, so one leaf reuse breaks both uses. B2's counter and leaf bitmap guard both, because both uses go through one signer.

## Privacy

The signature is public, like the metadata component that already shows which enclave signed the tx. The signature adds one new public fact: its leaf index `q`. This is the number of signatures that the enclave made before this one. An observer learns how many other operations an enclave signed between two txs, including operations that never reached the chain. Today this count is not public, because the per-note signatures are inside encrypted note logs.

## Migration size

This needs a new token contract, a new note format, and a migration. The BLS spike (PR #1706) touched about 110 files to change the note signature scheme. This proposal touches the same places and also these:

- `oxide_token_contract`: drop the note signature, add the DA component, and replace `k1_verify` with an LMS verify crate.
- `oxide_token_lib` and `oxide-lib-tee`: the signed encoding, the DA extractors, and the registration content hash.
- `tee-enclave`: `signTokenOperation` returns one signature, and finalization reads the signature from the tx effect.
- `oxide-client`: capsules, the operation collector, and the withdrawal recovery data.
- `end-to-end`: the transfer, withdraw and recovery suites.

## Rejected options

- **One signature per note, in extra logs.** Each note and each withdrawal would add 4 logs. A tx has at most 64 private logs, so a tx would carry about 10 notes at most. It also uses more budget leaves and DA.
- **A smaller PQ scheme inline.** Falcon-512 needs about 22 fields and still does not fit. Its signing uses floating point, a side-channel risk.
- **ML-DSA.** It is stateless, so it has no leaf-reuse risk. But it needs about 79 fields, a second key type in the enclave, and no Noir library exists.
- **P-384 inline.** It fits today's note, but it reaches only tier 1. C1 covers it.

## Open questions

1. Is the leaf index in public DA acceptable? If not, the signature would have to move into each recipient's encrypted note message, which multiplies its size by the number of recipients.
2. Should notes and L1 share one LMS key, or should each have its own tree? Two keys double the keygen time at boot (about 40–50 s each on prod enclaves).
3. Should the enclave keep secp256k1 note signatures beside LMS during a migration window, or should the new token contract accept LMS only?
