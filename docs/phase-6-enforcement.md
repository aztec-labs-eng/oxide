# Phase 6 - Real enforcement

Phase 5 introduces the off-chain `TEE` class and the final API shape. Phase 6 flips the on-chain side from "trust anything" to "trust only what the TEE signed." Each bridge function grows the trailing TEE args and starts constraining them; stubs from Phase 5 get replaced with real checks.

This doc is split by flow because the `TEE_SEAM:` comments in the contracts are split the same way.

## Deposit flow

Touches `packages/l2-contracts/oxide_bridge_contract/src/main.nr::claim`.

- Accept `(signature, notes_hash, exits_hash)` as trailing params.
- After `consume_l1_to_l2_message` and the balance `add`, enqueue a public tail `_verify_tee_claim(digest, signature)` that verifies the signature against the TEE pubkey baked into `Config` over `sha256(claim_digest_preimage)`. Revert from the tail if the signature does not match - since the tail runs atomically with the rest of the tx, a failing tail aborts the whole claim (the balance increase is undone, no message consumption persists).
- Emit `Claimed { signature, notes_hash, exits_hash }` as an unconstrained event so off-chain settlement can match the claim to its attestation.
- Forward `(notes_hash, exits_hash)` into the public tail so they are bound to the TEE digest that was signed.

The TEE pubkey lives inside `Config` as four `Field` halves (`tee_x_hi`, `tee_x_lo`, `tee_y_hi`, `tee_y_lo`) - two halves per coordinate because a full 32-byte secp256k1 coord does not fit inside a single BN254 `Field`. `Config` is `PublicImmutable`, so the key cannot be rotated without a redeploy (acceptable for the PoC). Admin gating / rotation lives only on the L1 side.

## Withdrawal flow

Touches `packages/l2-contracts/oxide_bridge_contract/src/main.nr::withdraw` and `packages/l1-contracts/src/Portal.sol::withdraw`.

### L2 withdraw

- Accept the same `(signer_index, signature, notes_hash, exits_hash)` trailing params.
- Verify the signature between `balances.sub` and `message_portal`. Keep the ordering: a failing sig must abort the whole tx so no message is emitted and no notes are spent.
- Emit `Withdrawn { tee_sig }` and enqueue `_yeet(notes_hash, exits_hash)`.

### L1 Portal.withdraw

- Restore the full Phase-5-tee.md signature: `(recipient, amount, epochNumber, leafIndex, path, l1BlockNumber, withdrawalDigest, teeSignature)`.
- Look up `l1BlockHash` via EIP-2935 (`HISTORY.get(l1BlockNumber)`).
- Recompute `digest = keccak256(abi.encode(withdrawalDigest, l1BlockNumber, l1BlockHash, message, epochNumber, leafIndex))`.
- `ECDSA.recover(digest, teeSignature)` must be a member of the L1 `TeeRegistry` (new contract, Ownable mapping with `addTee` / `removeTee`).
- `$isWithdrawalSpent[withdrawalDigest]` guards against the TEE signing two different outbox messages for the same withdrawal intent. Set it after `OUTBOX.consume`.

## Registry shape

There is exactly one registry, and it lives on L1:

- L1: `TeeRegistry.sol`, Ownable, `mapping(address => bool)`, `addTee` / `removeTee`, `isRegisteredTee(address) view`.
- L2: no registry. `OxideBridge::Config` holds a single TEE pubkey (four `Field`s - `x_hi`, `x_lo`, `y_hi`, `y_lo`) baked in at `constructor` time. Rotating the key means redeploying the bridge (or later, adding a single admin-gated mutable pubkey slot - still not a registry).

Both sides verify the same secp256k1 signer so the off-chain TEE only holds one keypair. L1 does `ECDSA.recover -> address`; L2 does `std::ecdsa_secp256k1::verify_signature(pub_x, pub_y, sig, hashed_digest)` against the pubkey in `Config`.

The `signer_index` parameter is dropped from `claim` / `withdraw` since there is a single L2 pubkey. `signer_index` remains conceptually relevant only on L1 (the registry holds many addresses).
