---
"@oxide/oxide-client": minor
---

Add a second authorization factor to the refund circuit: per active note, the circuit now requires a Grumpkin-Schnorr-Poseidon2 signature under the owner's master tagging public key (`tpk_m`) over `poseidon2([unique_note_hash, l1_recipient], DOM_SEP__FROZEN_NOTES_AUTH)`. `SpendMetadata` gains `masterTaggingSecretKey`; `buildRefundProof` signs each spent note via the new `signFrozenNotesRefundAuth` helper (`refund_signature.ts`) and threads the signature through `RefundInputNote`. A leak of `nhk_m` alone is no longer sufficient to drain frozen funds; the prover must additionally hold `tsk_m`. `RefundVerifier.sol` was regenerated for the new vk (public-input layout unchanged).
