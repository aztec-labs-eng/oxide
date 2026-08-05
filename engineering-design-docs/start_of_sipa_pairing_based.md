# Pairing-Based Stealth Derivation with Provable, Non-Malleable Per-Index Secrets

This document specifies a stealth-address derivation in which:

- Two static keys, `a` (view-type) and `b` (spend-type), both enter the shared secret.
- The per-output nonce `k` is a deterministic index (subaddress-style), not a sender-chosen ephemeral scalar.
- The holder of `a` alone (without `b`) can both **compute** the derivation and **prove** it correct with a single sigma protocol (Chaum–Pedersen DLEQ) — no SNARK, no hash circuit.
- Revealing the proof for index `k` does **not** allow the verifier to compute the secret for any other index `k₁`.

The last property is the entire point. It is exactly the property that fails in the naive scheme.

---

## 1. Why the naive scheme breaks

The naive derivation puts the index in the **exponent**:

```
S_k = g^(a·b·k) = D^k        where D = g^(ab)
```

All per-index secrets are powers of a single master point `D`. This algebraic structure is fatal to any proof that reveals `S_k` as a group element: a verifier who learns `S_k` and knows `k` (indices are public or sender-known by assumption) computes

```
D = S_k^(1/k)                (k is invertible mod the group order)
S_{k₁} = D^{k₁}              for every other index k₁
```

and the stealth property collapses globally from a single revealed point. The hash `Hash(S_k)` was masking this malleability, which is why the naive scheme seems to force the hash inside a zero-knowledge circuit: the group element underneath it can never be shown to anyone.

**Root cause:** `g^k` and `g^(k₁)` are algebraically related (one is a known power of the other), so anything raised to a static secret inherits that relation.

**Fix:** move the index from the exponent to the **base**, via a hash-to-curve function. `H₁(k)` and `H₁(k₁)` are, under the random-oracle model, independent uniformly random points with no known discrete-log relation between them. Raising them to a static secret produces values that are unlinkable under CDH — this is precisely the unforgeability structure of BLS signatures and the pseudorandomness structure of BLS-based VRFs.

---

## 2. Setting and notation

Work in an asymmetric (Type-3) bilinear group:

```
e : G₁ × G₂ → G_T
```

- `G₁`, `G₂`, `G_T` are cyclic groups of prime order `q`.
- `g₁` generates `G₁`, `g₂` generates `G₂`.
- `e` is non-degenerate and bilinear: `e(P^x, Q^y) = e(P, Q)^(x·y)`.
- No efficiently computable isomorphism `G₂ → G₁` is assumed (Type 3), which is the setting of BLS12-381.

Hash functions:

- `H₁ : {0,1}* → G₁` — hash-to-curve into `G₁` (RFC 9380, e.g. `BLS12381G1_XMD:SHA-256_SSWU_RO_`), modeled as a random oracle.
- `H_addr : G_T → {0,1}^ℓ` — the address/output hash (any standard hash; it stays **outside** the proof).
- `H_FS : {0,1}* → Z_q` — Fiat–Shamir challenge hash with its own domain-separation tag.

Static keys:

| Party | Secret | Public |
|---|---|---|
| View-key holder | `a ∈ Z_q` | `A₁ = g₁^a` (and optionally `A₂ = g₂^a`) |
| Spend-key holder | `b ∈ Z_q` | `B₂ = g₂^b` |

The choice of which key gets a `G₂` public key matters and is discussed in §7.

---

## 3. The derivation

For index `k` (an integer, a string, a counter — anything canonically encodable), define the per-index shared secret in the target group:

```
S_k = e(H₁(k), g₂)^(a·b)
```

and the stealth output tag / address component:

```
addr_k = H_addr(S_k)
```

(If your address format additively binds the spend key, e.g. Monero-style `P_k = H_addr(S_k)·G + B` on some signing curve, everything below is unchanged; the proof concerns `S_k` and the verifier finishes the address equation in the clear.)

### 3.1 Computing `S_k` from each side

Neither party needs the other's scalar; each needs only the counterpart's **public** key.

**Holder of `a`** (knows `a`, `B₂ = g₂^b`):

```
V_k = H₁(k)^a            ∈ G₁
S_k = e(V_k, B₂) = e(H₁(k), g₂)^(a·b)
```

**Holder of `b`** (knows `b`, and needs `A₂ = g₂^a` published):

```
W_k = A₂^b = g₂^(a·b)     ∈ G₂     (index-independent; compute once)
S_k = e(H₁(k), W_k)
```

Bilinearity makes both expressions equal `e(H₁(k), g₂)^(ab)`. Note the asymmetry: the `a`-holder does one small `G₁` exponentiation per index plus a pairing; the `b`-holder precomputes one `G₂` point once and then does one pairing per index.

---

## 4. The proof (what the `a`-holder shows a verifier)

**Claim to prove:** "`addr_k` is the correct stealth output for index `k` under keys `A₁`, `B₂`."

**Protocol:**

1. Prover computes and reveals the intermediate point
   ```
   V_k = H₁(k)^a ∈ G₁
   ```
2. Prover gives a Chaum–Pedersen DLEQ proof `π` that the same exponent `a` links both pairs:
   ```
   log_{g₁}(A₁) = log_{H₁(k)}(V_k)
   ```
3. Verifier checks `π`, then computes in the clear:
   ```
   S_k   = e(V_k, B₂)
   addr_k =? H_addr(S_k)
   ```

The hash `H_addr` never appears inside any zero-knowledge relation. The only ZK statement is a two-base discrete-log equality — the cheapest sigma protocol there is.

### 4.1 The DLEQ in full (non-interactive, Fiat–Shamir)

Public input: `g₁, A₁, P = H₁(k), V_k`. Witness: `a`.

**Prove:**

```
r  ←$ Z_q                        (fresh uniform randomness; see §8 on derandomization)
T₁ = g₁^r
T₂ = P^r
c  = H_FS( DST ‖ ser(g₁) ‖ ser(A₁) ‖ ser(P) ‖ ser(V_k) ‖ ser(B₂) ‖ k ‖ addr_k ‖ ser(T₁) ‖ ser(T₂) )
z  = r + c·a   (mod q)
π  = (c, z)                      (or (T₁, T₂, z); both encodings are standard)
```

**Verify:**

```
T₁' = g₁^z · A₁^(−c)
T₂' = P^z  · V_k^(−c)
accept iff c == H_FS( DST ‖ ser(g₁) ‖ ser(A₁) ‖ ser(P) ‖ ser(V_k) ‖ ser(B₂) ‖ k ‖ ser(T₁') ‖ ser(T₂') ‖ … )
```

Notes on the transcript:

- **Bind everything.** Include `B₂`, `k`, and `addr_k` in the challenge even though the DLEQ statement doesn't mathematically need them. This prevents a proof generated for one context from being replayed in another (proof malleability across statements).
- `DST` is a domain-separation tag unique to this protocol and distinct from the hash-to-curve DST.
- `ser(·)` is a canonical (compressed) point serialization; never hash raw uncompressed coordinates without fixing a unique encoding.

This proof is `2` scalars (or `2` group elements + `1` scalar) — well under 200 bytes on BLS12-381. Proving costs two `G₁` exponentiations; verifying costs four multi-exponentiations in `G₁` plus one pairing for the address check.

---

## 5. Why revealing `V_k` is safe

This is the property the naive scheme lacked, so it deserves care. The verifier ends the protocol knowing:

```
A₁ = g₁^a,   B₂ = g₂^b,   k,   V_k = H₁(k)^a,   S_k = e(H₁(k), g₂)^(ab)
```

**Question:** can they compute `S_{k₁}` (equivalently `V_{k₁} = H₁(k₁)^a`, or the master value `e(g₁,g₂)^(ab)`) for any `k₁ ≠ k`?

**Answer:** not without breaking co-CDH in the random-oracle model. The map `k ↦ H₁(k)^a` is exactly a **BLS signature** on message `k` under key `a`. The statement "seeing signatures on messages `k ∈ Q` doesn't let you produce a signature on `k₁ ∉ Q`" is BLS unforgeability, reducible to co-CDH (Boneh–Lynn–Shacham 2001). Equivalently, `k ↦ H_addr(e(H₁(k)^a, B₂))` is a BLS-style **verifiable random function**: outputs on unqueried indices remain pseudorandom even given outputs and proofs on queried ones.

The structural contrast with the naive scheme:

| | Naive (`S_k = D^k`) | This scheme (`V_k = H₁(k)^a`) |
|---|---|---|
| Relation between index points | `g^{k₁} = (g^k)^{k₁/k}` — known scalar relation | `H₁(k)` vs `H₁(k₁)` — independent random points |
| One revealed secret ⇒ master secret? | Yes: `D = S_k^{1/k}` | No: extracting `a` or `g₁^{ab}`-type values from `V_k` is discrete log / co-CDH |
| One revealed secret ⇒ other indices? | Yes, all of them | No, each index is a fresh CDH instance |

Two further points:

- **The DLEQ leaks nothing beyond `V_k`.** Chaum–Pedersen is honest-verifier zero-knowledge, and the Fiat–Shamir version is simulatable in the ROM. So the proof adds no information; safety reduces entirely to "is publishing `V_k` safe," answered above.
- **Unlinkability of addresses across indices** (for third parties who don't hold `a` or `b` and weren't shown proofs) follows from the VRF pseudorandomness: `addr_k` values are indistinguishable from independent random strings. A verifier who *was* shown the proof for index `k` learns that specific linkage — which is inherent to what a proof of correct derivation means — and nothing about other indices.

---

## 6. Security assumptions, stated plainly

1. **co-CDH** in `(G₁, G₂)`: given `g₁, g₁^x, g₂, g₂^x, P ∈ G₁`, computing `P^x` is hard. → non-malleability across indices (§5).
2. **Random-oracle model** for `H₁` (hash-to-curve) and `H_FS` (Fiat–Shamir). RFC 9380's `_RO_` suites give indifferentiable hash-to-curve, which is what the BLS/VRF reductions expect.
3. **Discrete log** in `G₁` (implied by co-CDH): soundness of the DLEQ — a prover who convinces the verifier actually used the `a` behind `A₁` (special soundness extracts `a` from two accepting transcripts).
4. Nothing is assumed about `H_addr` beyond ordinary preimage/collision resistance for whatever your address format requires; it is never inside a proof.

There is no trusted setup anywhere. The only "structured" object is the pairing-friendly curve itself.

---

## 7. Which key goes in which group

The construction as written puts:

- `H₁(k)` and `V_k` in `G₁` (small elements, cheap exponentiation — good, since these are per-index),
- `B₂` (and optionally `A₂`) in `G₂` (large elements, but static — computed and published once).

Considerations:

- **If only the `a`-holder ever proves**, you need `A₁ ∈ G₁` (for the DLEQ) and `B₂ ∈ G₂` (for the pairing). The `b`-holder additionally needs `A₂ ∈ G₂` to compute secrets on their own; publish both `A₁` and `A₂`, ideally with a proof or pairing check that they share the exponent: `e(A₁, g₂) == e(g₁, A₂)` — verifiable by anyone with two pairings, no extra proof needed.
- **If the `b`-holder must also prove** correctness of derivations, symmetry requires `B₁ ∈ G₁` as well, and their DLEQ statement becomes `log_{g₁}(B₁) = log_{H₁(k)}(V'_k)` with `V'_k = H₁(k)^b`, verifier finishing with `e(V'_k, A₂)`. Same shape.
- Swapping the roles of `G₁`/`G₂` wholesale is possible; keep the *per-index* objects in `G₁` since there are many of them.

---

## 8. Implementation checklist

- **Curve:** BLS12-381 is the default choice (widely implemented: blst, arkworks, gnark-crypto, zkcrypto/bls12_381). BN254 works if you need EVM precompile compatibility, at a lower security margin (~100-bit).
- **Hash-to-curve:** use RFC 9380 `hash_to_curve` (not `encode_to_curve`) with a protocol-unique DST, e.g. `MYPROTO-V01-CS01-with-BLS12381G1_XMD:SHA-256_SSWU_RO_`. Canonically encode `k` (fixed-width integer or length-prefixed bytes) before hashing.
- **Subgroup checks:** validate that every received point (`A₁`, `B₂`, `V_k`, proof commitments if transmitted) is in the correct prime-order subgroup. BLS12-381 has cofactors in both groups; modern libraries expose fast subgroup checks. Skipping this enables small-subgroup and invalid-point attacks against the DLEQ.
- **Reject identity:** `V_k = O` or `A₁ = O` must be rejected.
- **Derandomize the DLEQ nonce** `r` if the prover environment is at risk of bad RNG: `r = H(a ‖ transcript)` RFC-6979-style. A repeated `r` across two different challenges reveals `a` outright.
- **Constant-time scalar arithmetic** for operations involving `a` (the `G₁` exponentiation `H₁(k)^a` and the response `z = r + c·a`).
- **Serialization:** compressed points, fixed formats, and hash exactly the bytes you transmit. Any ambiguity between "bytes hashed" and "bytes parsed" is a malleability bug.
- **`G_T` handling:** `S_k` lives in `G_T` (an extension-field element, 576 bytes on BLS12-381). It is only ever an input to `H_addr`; canonicalize its encoding before hashing and never compare `G_T` elements across different pairing implementations without a fixed serialization.

---

## 9. Costs

Per proved index, on BLS12-381 (rough orders of magnitude on commodity hardware):

| Operation | Party | Cost |
|---|---|---|
| `H₁(k)` hash-to-curve | both | ~50–100 µs |
| `V_k = H₁(k)^a` | prover | ~80 µs (G₁ mul) |
| DLEQ prove | prover | 2 G₁ muls, ~160 µs |
| DLEQ verify | verifier | 2 double-muls in G₁, ~250 µs |
| `e(V_k, B₂)` | verifier | ~600 µs–1 ms (one pairing) |
| Proof size | — | ~96–160 bytes |

Compare: a Groth16 proof of `SHA-256(S_k)` requires circuit compilation, a trusted setup (or a universal one via PLONK), proving times in the hundreds of milliseconds to seconds, and an implementation attack surface orders of magnitude larger. The pairing here replaces all of that with one well-understood operation.

---

## 10. Summary

```
Keys:        a (view), b (spend);  A₁ = g₁^a,  A₂ = g₂^a,  B₂ = g₂^b
Derivation:  S_k = e(H₁(k), g₂)^(ab)
             a-side: e(H₁(k)^a, B₂)        b-side: e(H₁(k), A₂^b)
Address:     addr_k = H_addr(S_k)           (hash outside all proofs)
Proof:       reveal V_k = H₁(k)^a
             DLEQ: log_{g₁} A₁ = log_{H₁(k)} V_k        (Chaum–Pedersen, ~100 bytes)
Verify:      check DLEQ;  check addr_k == H_addr(e(V_k, B₂))
Safety:      k ↦ H₁(k)^a is a BLS signature/VRF: revealing index k's
             secret+proof leaves every other index protected under co-CDH.
```

The design principle worth remembering: **when per-instance secrets must be provable and revealable, the instance identifier must enter through a random oracle into the group (the base), never as a scalar on a shared point (the exponent).** Scalars preserve algebraic relations; hash-to-curve destroys them.