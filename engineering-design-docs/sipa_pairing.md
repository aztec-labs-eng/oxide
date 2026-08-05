# Pairing-based SIPA resolution

## Summary

SIPA resolution proves that a stealth deposit address was derived correctly for the name a sender typed. Today that proof is a Honk proof of a Noir circuit. This document replaces it with a Chaum–Pedersen DLEQ proof over BN254 plus one pairing.

The goal is to make proof generation much faster. The resolver currently runs a Honk prover on every resolution request, which takes seconds and a lot of memory. There is an open task to move proving to separate infrastructure so it can scale. With a DLEQ proof, generating a proof takes about a millisecond, so the gateway needs no prover and that task goes away.

The change works because the verifier is allowed to learn the shared secret. Once the verifier knows the secret, it can compute every hash in the derivation itself (`sha256`, `poseidon2`, `keccak`). None of those hashes need to be inside a zero-knowledge proof any more. All that is left to prove is that two discrete logarithms are equal, which takes about 100 bytes.

Letting the verifier learn the secret has a cost: the secret has to be a pairing of two public keys. That means:

- the recipient needs a key on a pairing-friendly curve, and
- the per-resolution index has to be hashed into a curve point, rather than used as a scalar exponent.

The recipient keeps their secp256k1 key as well. The shared secret is derived on BN254; the secp256k1 key is used for the recovery address, whose private key has to sign an Ethereum transaction.

Comparison:

| | Today | This design |
|---|---|---|
| Resolver work per resolution | Honk prove: seconds, hundreds of MB | ~1 ms, no prover process |
| Response size | kilobytes | 224 bytes |
| Verifier artifact | 104 KB generated verifier, regenerated and re-pinned on every circuit change | hand-written BN254 library, changes only when the protocol does |
| Recipient self-recovery | ~4k candidate indices/s/core | ~1–2k/s/core |
| Sender learns | the commitment | the commitment and its salt |

## What the proof has to cover

The resolver holds a long-lived secret. It is not trusted for either of the two properties senders and recipients care about:

- **Binding**: the deposit address pays the L2 account registered under the name, and nobody else.
- **Recoverability**: the recipient can find and spend the deposit without help from the resolver.

The resolver is trusted to broadcast the SIPA on L2. Recoverability is what keeps that trust small: if the broadcast never comes, the recipient can still get the funds.

The two properties are established in different ways, which is what determines the scope of the proof:

- Binding needs no proof. The registry computes `recipientCommitment` itself, using a salt it derived and an L2 address it read from its own storage. The resolver never supplies the L2 address, so it cannot substitute one.
- Recoverability is what the DLEQ proves. It shows the salt is one of the salts the recipient can enumerate on their own. Without it, the resolver could invent a salt, build a commitment that looks correct and pays the right L2 account, and leave the funds unclaimable if it never broadcasts.

## Keys

Each user has two public keys in the registry. Both are stored in plaintext.

| | Curve | Held by | Role |
|---|---|---|---|
| `stealthPublicKey` | secp256k1 | user | recovery-address tweak base |
| `B₂ = [b]g₂` | BN254 G₂ | user | shared-secret derivation |
| `A₁ = [a]g₁` | BN254 G₁ | resolver | shared-secret derivation, DLEQ statement |
| `A₂ = [a]g₂` | BN254 G₂ | resolver | shared-secret derivation, recipient side |

The resolver no longer needs a secp256k1 key, so that field is removed.

The resolver publishes its key as two points because the two sides of the derivation need different ones. The DLEQ is computed in G₁ and needs `A₁`. The recipient's own derivation needs `A₂`. Both points must use the same scalar `a`, and anyone can verify that with one pairing:

$$e(A_1, g_2) = e(g_1, A_2)$$

The registry checks this at resolver signup. The check matters: the DLEQ proves a resolution is correct with respect to `A₁`, while the recipient's recovery scan derives salts from `A₂`. If the two scalars could differ, a resolution could pass verification and still be impossible for the recipient to find.

At signup a user also proves they know `b`, with a BLS signature over `(chainId, registry, userAddress)` verified as `e(σ, g₂) = e(H₁(msg), B₂)`. This is one pairing check, and it stops a user from registering somebody else's `B₂`.

Both checks use the EIP-197 pairing-check precompile, which rejects points outside the order-`r` subgroups. So the checks also serve as subgroup validation, which gives the rest of the design a useful invariant: **a G₂ point only enters storage after a successful pairing check.** No other code path has to validate a G₂ point, which is good, because doing so cheaply is hard.

## Derivation

For a resolution index `(day, nonce)`:

```
P    = H₁( DST_INDEX ‖ A₁ ‖ B₂ ‖ day ‖ nonce )        ∈ G₁       hash-to-curve
S    = e(P, g₂)^(ab)                                  ∈ G_T
salt = sha256_to_field( ser(S) )                      ∈ F_r
```

`recipientCommitment` and `recoveryAddress` are then computed from `salt` by functions the protocol already has: `poseidon2([salt, l2Address], DOM_SEP__SECRET_HASH)` and `eth_address(stealthPublicKey + [salt]G)`. `salt` still comes out of `sha256_to_field`, so it stays below `2^248` and the existing uniqueness argument for the recovery tweak still holds. The L2 note format, the SIPA broadcast, and the three refund circuits do not change.

Neither party holds both `a` and `b`. Each computes `S` from its own scalar and the other's public key, and bilinearity makes the results equal:

```
resolver:   V = [a]P                     S = e(V, B₂)  = e([a]P, [b]g₂) = e(P, g₂)^(ab)
recipient:  W = [b]A₂   (once, ever)     S = e(P, W)   = e(P, [ab]g₂)   = e(P, g₂)^(ab)
```

### The index point must include the user's key

`H₁`'s input includes `B₂`, and it has to. `V = [a]P` is published in every resolution response. If `P` depended only on `(day, nonce)`, anyone holding one user's `V` could compute

$$e(V, B_2^{Y}) = e(P, g_2)^{a \cdot b_Y}$$

which is the salt of every other registered user at that index. From the salt they get the commitment, from the commitment the SIPA address, and from that the link between an on-chain deposit and a named L2 account. A single resolution response would deanonymize every user at that index.

Including `B₂` in the hash input gives each user a different index point, so the pairing above produces a value that means nothing.

`A₁` is included for the same reason applied to resolvers, and so that rotating a resolver key retires its index space.

### Why the index is hashed to a point

The alternative is to use the index as an exponent: `S_k = D^k`, for a per-user master value `D`. That breaks as soon as one `S_k` is published, because `D = S_k^{1/k}` recovers the master value and therefore every other index.

Hashing the index to a curve point removes that relationship. Under the random-oracle model `P_k` and `P_{k'}` are independent random points with no known discrete-log relation. That makes `k ↦ [a]P_k` a BLS signature and `k ↦ salt_k` a BLS-style VRF, so publishing one index's secret and its proof leaves the other indices pseudorandom under co-CDH.

The same property is why the recipient's recovery scan cannot be made cheap. There is no algebraic shortcut between indices, by design, so each candidate index costs a pairing.

## Proof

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

The Fiat–Shamir challenge covers more than the bare statement needs. It includes `chainId`, the registry address, both registered keys, and the index, so a proof cannot be replayed against a different chain, registry, user, or index.

`t` is a hash of the private key and every statement parameter, never sampled from an RNG. Two different statements therefore cannot share a `t`, and the same statement always produces the same proof. Including `a` in the hash is what keeps `t` secret.

`(c, z)` is two field elements. The full CCIP response is:

```
abi.encode(uint256 Vx, uint256 Vy, uint256 c, uint256 z, uint32 day, uint32 nonce, address expectedSIPA)
```

## On-chain verification

`resolveWithProof` runs as an `eth_call` in the sender's CCIP-read callback. Gas is therefore not a cost, only a limit: nodes cap `eth_call` at 50M by default.

1. Load the user and resolver records. Reject an unregistered name, a resolver with no record, or a rollup-version mismatch. Unchanged.
2. Check `day` is inside the ±30 minute grace window around `block.timestamp`. Unchanged.
3. Compute `P = hashToG1(DST_INDEX ‖ A₁ ‖ B₂ ‖ day ‖ nonce)`. Reject `V` if it is not on the curve or is the point at infinity. BN254 G₁ has cofactor 1, so being on the curve is enough to be in the subgroup.
4. Verify the DLEQ: 4 `ECMUL` and 2 `ECADD` precompile calls, about 24k gas.
5. Compute `S = e(V, B₂)` and `salt = sha256_to_field(ser(S))`.
6. Compute `recipientCommitment = poseidon2([salt, user.l2Address], DOM_SEP__SECRET_HASH)`.
7. Compute `recoveryAddress = eth_address(user.stealthPublicKey + [salt]G)` on secp256k1.
8. Compute `sipa = computeSIPA(commitment, recoveryAddress, user.rollupVersion, resolver.depositPool, resolver.depositFeeStore, day, nonce, resweepable = true)` and require it to equal `expectedSIPA`.
9. Return `sipa`.

Steps 6 and 7 replace the current code, which compares proof outputs against storage field by field. Computing the values is safer than comparing them: there is no list of bindings to maintain and no public input that can be left unchecked by mistake.

Step 8 keeps its current purpose. The address the resolver predicted has to match the one the registry derives, so a registry update between the resolver's response and the callback cannot give the sender an address the resolver is not watching.

Step 7 cannot be skipped or left to the resolver. `recoveryAddress` can sign funds out of a SIPA that was never swept, so a resolver that chose it freely could take every deposit no relayer picks up.

### No precompile returns a G_T element

This constraint drives most of the implementation. EIP-197 (BN254) and EIP-2537 (BLS12-381) both provide a pairing *check*: they compare a product of pairings against one and return a boolean. Neither returns the target-group value. Step 5 needs the bytes of `S`, so the pairing has to be implemented in EVM code.

Three workarounds look plausible and none of them work:

- **The resolver supplies `S` and the verifier checks it.** A pairing check can only test whether a product equals one. `S` is an arbitrary G_T element and the resolver cannot produce a G₁/G₂ preimage for it.
- **Move the secret to G₁**, where a check would be enough: the resolver supplies `S₁`, the verifier checks `e(S₁, g₂) = e(V, B₂)` and hashes `S₁`. But `S₁ = [ab]P` is a co-CDH value. The resolver has `a` and `B₂ = [b]g₂`, and in a Type-3 group it cannot apply `b` to a G₁ point, so it cannot compute `S₁` at all.
- **Have both sides pair the same canonical inputs**, `(P, W)` with `W = [ab]g₂`. Then the final exponentiation is unnecessary and the raw Miller loop output can be used. But the verifier would need `W`, and `W` is a per-user master value: any sender given `W` could compute every past and future salt for that user.

The underlying reason is that the shared secret has to be computable by the resolver from `a` alone and by the recipient from `b` alone, and the only value with that property is a pairing result. A verifier can therefore only reach the shared secret as a G_T element, so the EVM has to be able to compute one.

That determines the curve, and it argues against BLS12-381 even though BLS12-381 is the usual choice. BLS12-381's precompiles cover the DLEQ and hash-to-curve, but its base field does not fit in an EVM word, so an Fp12 tower in the EVM needs multi-limb arithmetic and the pairing costs far more than any `eth_call` budget allows.

BN254's `Fp` fits one word, so an Fp multiplication is a single `MULMOD` at 8 gas. `ECMUL`, `ECADD` and `ecPairing` cover everything except step 5. Step 5 comes to roughly 16k Fp multiplications: about 6,300 for the Miller loop (64 doubling steps at roughly 87 each, plus the addition steps and the two BN-specific Frobenius steps) and about 9,750 for the final exponentiation, where three exponentiations by the 63-bit curve parameter dominate. That is 128k gas in raw opcodes, and 1–3M gas once Solidity's stack and memory overhead is included, against a 50M `eth_call` cap.

Bytecode size is the tighter constraint: the tower arithmetic, line functions, Frobenius constants and final-exponentiation chain should come to 6–15KB against EIP-170's 24,576 limit. If they do not fit, the Miller loop and the final exponentiation can be split into two libraries.

The tradeoff is BN254's security margin of about 100 bits. Here that margin protects unlinkability, not funds: recovering `a` or `b` reveals who a deposit was for but does not allow anyone to move it.

### Solidity components

Three pieces of new arithmetic. All are reached only from the view path, and all are linked libraries, to keep `AccountRegistry` under the EIP-170 bytecode limit. `SIPAFactory` is already a linked library for the same reason.

- **BN254 pairing returning the G_T value.** Miller loop and final exponentiation over the Fp12 tower. This is the largest new component and the first thing to prototype, for both gas and bytecode size.
- **Poseidon2 over BN254**, matching Aztec's parameters and separator convention exactly.
- **secp256k1 point addition and fixed-base scalar multiplication**, in Jacobian coordinates with one `MODEXP` inversion at the end.

Hash-to-curve into G₁ uses RFC 9380's framework — `expand_message_xmd` with SHA-256, then an SVDW map, with `MODEXP` for the square roots — but not a registered suite, because RFC 9380 does not cover BN254 and publishes no test vectors for it. The map is therefore specific to this protocol, with its own domain-separation tag and its own test vectors. The existing BLS-on-BN254 Solidity implementations (hubble's `BLS.sol` and the projects derived from it) already use an `expand_message_xmd` plus SVDW convention and ship matching Solidity and TypeScript code. Adopting their convention is better than inventing one, mainly for the test vectors.

### Libraries

For the off-chain side, `@noble/curves` provides what we need. Its `bn254` module has the full Fp12 tower and `pairing(P, Q, withFinalExponent?)`, targets the EIP-197 variant of the curve, and documents its tower: `Fp²[u] = Fp/u²+1`, `Fp⁶[v] = Fp²/v³−9−u`, `Fp¹²[w] = Fp⁶/w²−v`. That tower is the reference the Solidity implementation must match, and `ser(S)` is defined against it. Two things are missing — `mapToCurve` and point serialization are unimplemented for BN254 — but this design has to write both anyway.

For the on-chain side there is nothing. No upstream project implements a BN254 Miller loop and final exponentiation that return the G_T value, so it has to be ported. That port is what gates the design. The surrounding parts (SVDW hash-to-curve, pairing-check wrappers) do exist in the BLS-on-BN254 Solidity implementations and should be reused.

## Recipient-side recovery

The recipient computes `W = [b]A₂` once and caches it. Each candidate index then costs one hash-to-curve and one pairing. `W` is fixed, so the G₂ line functions can be precomputed, which puts a candidate at roughly 0.5–1 ms in wasm, against about 0.25 ms for today's secp256k1 multiplication. Enumeration is therefore 2–4× more expensive, and as explained above it cannot be made cheaper.

Two changes keep the cost manageable.

**The index is public, so it can be recorded.** `day` and `nonce` are added to the SIPA's immutable args. In the common recovery case — a relayer swept the deposit but the resolver never broadcast a usable note — the recipient reads the index off the deployed clone's bytecode and derives the salt with one pairing, with no enumeration at all. Enumeration is only needed when nothing ever swept the deposit, because then the funded address was never deployed and the only way to find it is to derive it. Publishing the index reveals nothing on its own: getting from an index to a salt needs `V` or `W`.

**Index allocation is uniform-random with rejection**, over `MAX_NONCE = 2^20` per `(resolver, user, day)`. The resolver already keeps per-`(user, day)` state, so re-drawing on a collision costs nothing.

Random allocation is needed because `nonce` is now visible to whoever requested the resolution. With sequential allocation, an attacker could resolve a name twice an hour apart and subtract the two nonces to learn exactly how many resolutions happened in between, including everyone else's. Uniform draws reveal nothing. The cost is that the tail case needs a full scan of the space: about 1M pairings, or a couple of minutes across cores. Exhausting the space would take 2^20 resolutions for one name in one day, which the gateway's per-`(IP, name)` token bucket makes impractical.

Rotating a resolver key retires an index space, because `A₁` is part of `P`. The registry already emits an event with the old and new value for every field change, so a recipient can reconstruct the historical `(A₁, A₂)` pairs from logs and scan each day with the key that was current then.

## What the sender learns

The sender learns the salt. Today they learn only the commitment. The effects are limited:

- **No theft.** Spending a deposit means consuming the L1→L2 message as the L2 account named in the commitment. The salt is a preimage, not an authorization.
- **No new linkage.** The salt links one commitment to one L2 address: the deposit the sender just made, for a recipient they looked up by name moments earlier.
- **Nothing beyond that deposit.** Salts at other indices stay pseudorandom under co-CDH, and other users' salts are unreachable because the index point includes `B₂`.
- **The claim stays hidden.** The recipient's nullifier is derived from their own secret, so the sender cannot see when the deposit is consumed.
- **Nothing new on chain.** Resolution is an off-chain request plus an `eth_call`, and none of it is published.

This is also consistent with an assumption the portal already makes: `sharedSecretSalt` is a high-entropy salt known to the depositing application and to the recipient. Resolution now adds the sender to that set.

## Migration

Deleted: `resolver_circuit` and its fixed-base comb tables, the generated and pinned resolver verifiers, the `resolver-proof` package, and the gateway's prover path.

Changed: `AccountRegistry` records and verification path; `SIPA.Args` and the SIPA address preimage, and therefore `SIPAFactory`, `predictSIPA`, `deploySIPAContract` and the L2 broadcast args; `resolver-lib`'s derivation; the resolver's nonce allocation; the recovery-kit scan.

Unchanged: `compute_recipient_commitment`, the SIPA note format, the deposit pool and sweep path, all three refund circuits, the portal, the enclave.

Adding `day` and `nonce` to `SIPA.Args` changes every SIPA address. It is separable from the cryptographic change — the alternative is to leave the args alone and accept a full enumeration on every recovery — but both change the address preimage, so they should land together.

Order of work: prototype the Solidity BN254 pairing first, because its gas and bytecode cost decide whether on-chain verification is possible at all. Then the derivation in TypeScript with cross-implementation test vectors, then the registry, then the gateway and the recovery kit.

## Risks

**`ser(S)` has to match across implementations.** Fp12 tower representations differ between libraries. If the Solidity verifier and the TypeScript resolver disagree, every resolution is rejected, or worse, accepted with a salt the recipient cannot reproduce. Mitigation: document one coefficient order and run differential tests over random inputs between Solidity, TypeScript and Noir in CI. The same applies to Poseidon2's parameters and to the hash-to-curve map.

**A hand-written pairing is new code to audit.** It is smaller and easier to read than a 2,500-line generated verifier, and it has no proving system, witness generation or verification key behind it. But it is arithmetic we own, and a bug in the twist convention or the final-exponentiation chain will not show up in a happy-path test.

Two things limit the exposure. Every layer can be differential-tested against noble separately, not just the final result: Fp2, Fp6 and Fp12 arithmetic, the Frobenius maps, and — because `pairing()` takes a `withFinalExponent` flag — the raw Miller loop output on its own. And the library only runs in a view function, so a bug cannot move funds. A wrong pairing result produces a wrong salt, a wrong commitment, and an address that fails the `expectedSIPA` check, so the resolution reverts. The case that is not fail-closed is a malicious resolver steering into a buggy path to produce a resolution the recipient cannot reproduce, which costs recoverability rather than binding.

**The `eth_call` gas limit.** If the pairing plus Poseidon2 plus the secp256k1 multiplication exceeds what public RPC providers allow, CCIP-read stops working in generic wallets. Measure this early. The fallback is to run the same checks client-side in `oxide-client`, which costs generic-wallet compatibility but not security. That fallback also reopens the curve choice: a verifier that never runs in the EVM should use BLS12-381, for the 128-bit margin, the registered RFC 9380 suite and the much better library support. The curve and the place verification happens are one decision, not two.

**BN254's ~100-bit security margin** applies to keys that are long-lived and published. It is acceptable because those keys protect unlinkability rather than funds, and rotation is supported, but it is a deliberate reduction from the 128-bit alternative.

## Open decisions

- Whether `day` and `nonce` in `SIPA.Args` ship with this change or separately.
- `MAX_NONCE = 2^20` trades tail-case recovery time against resistance to nonce exhaustion by a botnet. Other values in that range are defensible.
- Whether to adopt the hubble-derived SVDW hash-to-curve convention or define our own, once we know its Solidity cost and how good its test vectors are.
