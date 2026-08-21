# KZG blob openings in the TEE

Status: draft. This document describes a KZG-based replacement for the Poseidon2 sponge replay in the enclave's tx-effects verification. The mechanism is implemented and measured; the checkpoint-header authentication step is an open design decision and is not implemented yet.

## Problem

To prove that a note was included in a tx at a given anchor block hash, the enclave authenticates the block's blob field stream against `BlockHeader.spongeBlobHash` (`tee-enclave/src/verify_and_decode_tx_effects.ts`). This absorbs up to 24576 field elements into a Poseidon2 sponge once per spent note, on single-threaded WASM bb.js. The worst benchmark case (64 spends, full 6-blob checkpoint) takes ~40 s in the enclave and moves a ~142 MB request.

## Mechanism

EIP-7594 splits each blob into 128 cells of 64 field elements, each with its own KZG proof. The code is systematic: cells 0..63 contain the blob's 4096 fields verbatim and in order. `verifyCellKzgProofBatch` verifies any set of cells from any set of blobs with one batched pairing check. The native KZG module (`@crate-crypto/node-eth-kzg`) is already part of the enclave image as a dependency of `@aztec/blob-lib`.

The new path (`tee-enclave/src/verify_and_decode_tx_effects_kzg.ts`) works per referenced checkpoint:

1. The client sends the checkpoint header, the checkpoint's blob commitments, and the data cells that cover the checkpoint's field stream from field zero up to the end of the tx block, with their cell proofs (`KzgTxEffectsHints` in `oxide-lib/src/types.ts`; production in `oxide-client/src/produce_kzg_tx_effects_hints.ts`).
2. The enclave checks that the commitments' EIP-4844 versioned hashes hash to `checkpointHeader.blobsHash`.
3. The enclave verifies all cells with one batched KZG cell proof verification. Cell `i` of the prefix is bound to commitment `floor(i / 64)` at cell index `i % 64`, so the client cannot shift, reorder, or omit cells.
4. The enclave parses the verified fields from field zero, block by block, until it finds the block whose end marker carries the tx block's number. Parsing must start at the stream origin: a parse started at a client-chosen offset could be misled by marker-shaped values embedded in user-controlled log fields.
5. The enclave checks the found block's end blob data field by field against the archive-constrained tx block header (timestamp, last archive root, the three partial state roots and their next-available leaf indices, the l1-to-l2 message root and index, total mana). The block-end data duplicates these header fields, so a match proves the parsed range is exactly the tx block's effects.
6. The tx effect at `txIndexInBlock` is decoded from the parsed block.

The sponge, the previous-block-header hints, and the per-spend re-absorption all disappear from this path. The result is memoizable across the spends of one operation: all spends that share a checkpoint share one verification.

## The trust boundary: checkpoint header authentication

The block header contains no blob commitment; its only DA binding is `spongeBlobHash`. The `blobsHash` field lives on the `CheckpointHeader`, which is an L1 object, sha256-hashed, and not an archive leaf. Nothing reachable from the anchor block hash commits to it. The link between `spongeBlobHash` and the KZG commitments is proven only inside the rollup circuits plus the L1 point-evaluation precompile.

The KZG path therefore takes a `CheckpointHeaderAuthenticator` and is not wired into any signing flow yet. Options, in preference order:

1. **Verify a checkpoint or epoch root rollup proof in the enclave (planned).** Epoch proofs are UltraHonk proofs submitted to L1 calldata; their public inputs include the checkpoint header hashes. The enclave bakes the rollup verification key into its measured image and verifies the proof once (cacheable per epoch). Soundness does not require the proven epoch to be canonical: the circuits internally force any block header inside `blockHeadersHash` to be consistent with the blob fields and commitments, and the tx block header is separately archive-anchored. Cost to measure: one WASM Honk verification, estimated 0.5-3 s.
2. **Declared public input with downstream discharge.** Works for L1 withdrawals (the portal can check against rollup storage) but not for L2 spends: the token contract cannot reach checkpoint headers, so a forged `blobsHash` would allow fabricated note creation. Only viable with an L1-to-L2 message feed of attested `(checkpoint, blobsHash)` pairs.
3. **Upstream protocol change** that makes blob commitments archive-reachable. Cleanest long-term; out of our control.

## Measured numbers

`yarn workspace @oxide/tee-enclave bench:kzg` (x86 AWS host, Node 24, native KZG; the sponge numbers use the same bb.js backend the enclave ships):

| Operation | Time |
|---|---|
| KZG context init (once per enclave boot) | ~4.5 s |
| Client, per checkpoint: 6 commitments | ~120 ms |
| Client, per checkpoint: 6 x cells + proofs | ~360 ms |
| Enclave: sponge absorb 24576 fields (per spend today) | ~1.3 s (~40 s at 64 spends in the enclave benchmark) |
| Enclave: KZG verify 384 cells + field decode (per checkpoint) | ~160 ms |
| Enclave: KZG verify 32 cells (typical small block) | ~20 ms |

Worst case with 64 spends in one full checkpoint drops from ~83 s (this host) to ~0.16 s of KZG work plus one checkpoint-header authentication. Request size drops from ~142 MB to at most ~1.5 MB of cells per checkpoint.

## Follow-ups

- Implement the Honk-based `CheckpointHeaderAuthenticator` and measure it in the enclave image.
- Wire the KZG path into `validateSpends` behind the authenticator, keep the sponge path as fallback for blocks whose checkpoint proof is not yet on L1.
- Client-side epoch proof extraction from L1 calldata.
- Memoize `(checkpoint, verified prefix)` across the spends of one operation in the enclave.
