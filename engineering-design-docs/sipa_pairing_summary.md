# SIPA resolution without a SNARK

## The change

Every name resolution today makes the resolver generate a Honk proof of a Noir circuit. That proof shows the stealth deposit address was derived correctly for the name the sender typed. It is the slowest part of the gateway and the reason we have an open task to move proving onto separate infrastructure.

We can replace it with a Chaum–Pedersen DLEQ proof plus one pairing, which is about 100 bytes and takes milliseconds to make.

It works because the verifier is allowed to learn the shared secret. Once it knows the secret it can compute the commitment, the recovery address and every hash itself, so none of those need to be inside a proof. The only thing left to prove is that two discrete logarithms are equal.

The price is that the shared secret has to be a pairing of two public keys. So the user registers a BN254 key alongside their existing secp256k1 key: the BN254 key derives the shared secret, the secp256k1 key stays for the recovery address (which has to sign an Ethereum transaction).

## Speed

Resolver work per resolution:

| | Today | After |
|---|---|---|
| Operations | Honk prove over a circuit doing secp256k1 scalar multiplications, SHA-256 and Poseidon2 | 3 BN254 G₁ multiplications + 1 hash-to-curve + 1 pairing |
| Wall clock | seconds (needs measuring) | ~5–15 ms with `@noble/curves`, ~1 ms with a wasm pairing library |
| Memory | hundreds of MB for the prover | negligible |
| Response size | kilobytes | 224 bytes |

That is a three-orders-of-magnitude improvement, and it changes what the gateway is: an HTTP service doing a few curve operations per request instead of one wrapped around a prover. Concretely it removes:

- the proving half of GK-740 — no prover fleet, no Lambda, no queue
- `resolver_circuit`, the `resolver-proof` package, and bb from the gateway's dependencies
- `ResolverVerifier.sol` (104 KB generated) and its pinned copy, plus the regenerate-and-re-pin step on every circuit change

Verification cost moves the other way but not in a way anyone pays for: `resolveWithProof` is a view call in the CCIP-read callback, and the estimate is 1–3M gas against a 50M `eth_call` cap.

## What it costs

- **A BN254 pairing library in Solidity.** No precompile returns the pairing's output value, only a boolean check, so we have to implement the Miller loop and final exponentiation ourselves. Estimated 1–2 weeks to port from noble or gnark, 6–15 KB of bytecode. This is the piece to prototype first; everything else depends on it working.
- **Recipient self-recovery gets 2–4× slower** per candidate index (a pairing instead of a secp256k1 multiplication). Mitigated by putting the index in the SIPA's args, which removes enumeration entirely from the common recovery case.
- **All SIPA addresses move**, because the index is added to the address preimage.
- **BN254 gives ~100-bit security** instead of BLS12-381's 128. It protects unlinkability here, not funds: breaking the key reveals who a deposit was for, it does not let anyone move it.
- **The sender learns the salt** as well as the commitment. No theft (spending is bound to the L2 account in the commitment) and no linkage beyond the deposit they just made.

## Pitfalls

Sharp edges found while working through the design. Each one is silent if missed.

1. **The index point must include the user's key.** The proof publishes `V = [a]P` where `P` is hashed from the index. If `P` depends only on `(day, nonce)`, anyone holding one user's `V` can pair it with any other user's registered key and get that user's salt at the same index — so one resolution response deanonymizes every user at that index. `P` must be hashed from the user's key as well.

2. **The recovery address still has to be computed on chain.** It can sign funds out of a SIPA nobody swept. If the resolver were allowed to supply it, it could take every deposit no relayer picks up. This means secp256k1 point arithmetic in Solidity as well as the pairing.

3. **The resolver's two published points must be checked against each other.** The proof is verified against its G₁ point, the recipient's recovery scan derives from its G₂ point. If the two could use different scalars, a resolution could verify correctly and still be impossible for the recipient to find. One pairing check at signup, using the existing precompile.

4. **`ser(S)` must match byte for byte between Solidity and TypeScript.** Fp12 tower conventions differ between libraries. A mismatch either rejects every resolution or, worse, accepts one with a salt the recipient cannot reproduce. Pin noble's tower and differential-test in CI.

## Appendix: keys, derivation and proof

### Keys in the registry

All four are public and stored in plaintext.

| | Curve | Held by | Role |
|---|---|---|---|
| `stealthPublicKey` | secp256k1 | user | recovery-address tweak base |
| `B₂ = [b]g₂` | BN254 G₂ | user | shared-secret derivation |
| `A₁ = [a]g₁` | BN254 G₁ | resolver | shared-secret derivation, DLEQ statement |
| `A₂ = [a]g₂` | BN254 G₂ | resolver | shared-secret derivation, recipient side |

The resolver publishes its key twice because the two sides of the derivation need different groups: the DLEQ is computed in G₁, the recipient's derivation needs G₂. Both must use the same scalar `a`, checked at signup with `e(A₁, g₂) = e(g₁, A₂)`. The resolver's old secp256k1 key is removed.

### Derivation

For a resolution index `(day, nonce)`:

```
P    = H₁( DST_INDEX ‖ A₁ ‖ B₂ ‖ day ‖ nonce )     ∈ G₁      hash-to-curve
S    = e(P, g₂)^(ab)                               ∈ G_T
salt = sha256_to_field( ser(S) )                   ∈ F_r
```

`recipientCommitment` and `recoveryAddress` are then computed from `salt` by the functions the protocol already has, unchanged: `poseidon2([salt, l2Address], DOM_SEP__SECRET_HASH)` and `eth_address(stealthPublicKey + [salt]G)`.

Neither party holds both `a` and `b`. Each reaches `S` from its own scalar and the other's public key:

```
resolver:   V = [a]P                    S = e(V, B₂) = e([a]P, [b]g₂) = e(P, g₂)^(ab)
recipient:  W = [b]A₂  (once, ever)     S = e(P, W)  = e(P, [ab]g₂)   = e(P, g₂)^(ab)
```

### Proof

Public values: `g₁, A₁, P, V`. Witness: `a`. Statement: `log_{g₁} A₁ = log_P V`.

```
prove:   t  = H( DST_T ‖ a ‖ A₁ ‖ B₂ ‖ P ‖ V ‖ day ‖ nonce )    key + every statement parameter
         T₁ = [t]g₁ ,  T₂ = [t]P
         c  = H_FS( DST_FS ‖ chainId ‖ registry ‖ A₁ ‖ B₂ ‖ P ‖ V ‖ day ‖ nonce ‖ T₁ ‖ T₂ )
         z  = t + c·a   (mod r)
         π  = (c, z)

verify:  T₁' = [z]g₁ − [c]A₁ ,  T₂' = [z]P − [c]V
         c == H_FS( … T₁' ‖ T₂' )
```

The challenge covers more than the statement needs — chain, registry, both keys, the index — so a proof cannot be replayed elsewhere. `t` is a hash of the private key and every statement parameter, so two different statements can never share one, and the same statement always produces the same proof.

The full CCIP response is 224 bytes:

```
abi.encode(uint256 Vx, uint256 Vy, uint256 c, uint256 z, uint32 day, uint32 nonce, address expectedSIPA)
```

### What the registry checks

1. Load the user and resolver records; reject an unknown name or a rollup-version mismatch.
2. `day` inside the ±30 minute grace window.
3. Recompute `P`; reject `V` off-curve or at infinity.
4. Verify the DLEQ (4 `ECMUL`, 2 `ECADD`, ~24k gas).
5. `S = e(V, B₂)`, `salt = sha256_to_field(ser(S))`.
6. `recipientCommitment` from `salt` and the L2 address **read from storage** — this is what binds the deposit to the named recipient, and needs no proof.
7. `recoveryAddress` from `salt` and the user's secp256k1 key.
8. Rebuild the SIPA address and require it to equal the resolver's `expectedSIPA`.

The DLEQ is not what makes the address pay the right person — step 6 does that. The DLEQ proves the salt is one the recipient can find on their own, so the deposit stays recoverable if the resolver never broadcasts.
