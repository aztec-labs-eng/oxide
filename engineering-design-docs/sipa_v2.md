# SIPA v2: pairing-based resolution

- Owner: @jewelofchaos9
- Approvers: to be assigned
- Normative content: [section 6](#6-protocol-specification-normative). This document is self-contained.
- Related documents: [sipa.md](./sipa.md) describes SIPA v1, the system this design changes. [oxide.md](./oxide.md) describes the portal.
- Status: draft for review, 2026-08-28. The pairing, Poseidon2, hash-to-curve, index-allocation and DLEQ primitives are implemented and in review (see [section 10.3](#103-sequence-and-status)).
- Base note: sections 4, 5 and 10 describe the tree at the primitive train's base. `main` has since generalized the SIPA into an intent primitive (#511) and split resolution out of the AccountRegistry (#526). The wiring PRs must re-map those surfaces; the cryptography of section 6 is unaffected.

## Executive summary

SIPA v1 proves each name resolution with a Noir UltraHonk proof. The proof takes 3.8 s on the 3-vCPU gateway Lambda, while the sender pays one HTTP request. Standard wallets resolve ENS names automatically, so the gateway cannot authenticate senders and can only rate-limit by IP. This asymmetry is a denial-of-service surface.

SIPA v2 replaces the proof with three algebraic steps that the `AccountRegistry` contract checks itself:

1. The resolver hashes the resolution index `(day, nonce)`, together with the deployment and both keys, to a BN254 G₁ point `P`, and publishes `V = [a]P`.
2. A Chaum–Pedersen DLEQ proof shows that `V` uses the same secret `a` as the resolver's registered key `A₁ = [a]g₁`.
3. One BN254 pairing `S = e(V, B₂)` with the recipient's registered G₂ key `B₂ = [b]g₂` gives the shared secret. The registry, the resolver and the recipient each reach the same `S` from their own inputs, and nobody needs both secrets.

Two domain-separated hashes of `S` replace today's `sharedSecretSalt`: `commitmentScalar` feeds the Poseidon2 recipient commitment, and `recoveryTweak` feeds the recovery address. The nonce is drawn from a per-day FF1 permutation, so a public nonce reveals no counter position.

| Effect | v1 (measured) | v2 |
| --- | --- | --- |
| Resolver work per resolution | 3.8 s proof, hundreds of MB | ~30 ms in `@noble/curves`; ~1–2 ms with a native pairing |
| Response size | kilobytes | 224 bytes |
| `resolveWithProof` gas (sender's `eth_call`) | 3.85 M | 10.3–12.0 M projected; the pairing alone is 11.75 M measured with the G₂ subgroup check, 10.11 M without |
| Recipient self-recovery per candidate | 5.9 ms | 23 ms (4.2× slower, `@noble/curves`) |
| Prover, circuit, pinned verifier | required | deleted |

The cutover needs a fresh `AccountRegistry`, a Pool bound to it, and re-registration of every user and resolver with new keys. There is no dual verification path. The recipient wallet must understand v2 notes before the cutover; this is the main external dependency.

## Key words

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "MAY", and "OPTIONAL" in [section 1.5](#15-requirements) and [section 6](#6-protocol-specification-normative) are to be interpreted as described in [RFC 2119](https://datatracker.ietf.org/doc/html/rfc2119) and [RFC 8174](https://datatracker.ietf.org/doc/html/rfc8174). Other sections use plain language.

## 1 Introduction

### 1.1 Problem

A v1 resolution runs as follows. The sender's wallet calls `AccountRegistry.resolve`, which reverts with an EIP-3668 `OffchainLookup`. The wallet fetches the resolver's gateway URL. The gateway allocates a nonce for `(user, day)`, derives `sharedSecretSalt = H(userPublicKey · a · k)` with `k = H(day, nonce)`, and proves the derivation in a 125,105-gate Noir circuit. The wallet passes the proof to `resolveWithProof`, which verifies it against a pinned Honk verifier and returns the SIPA.

The proof is the problem:

- Proving takes 2.9 s at 3 threads (bb 5.0.0) plus ~0.5 s of witness generation. The gateway Lambda runs at 5,307 MB to get 3 vCPUs. bb 5.2 nightlies are 10–25 % slower on this circuit.
- The gateway cannot tell a sender from an attacker. Wallets issue the request without user interaction, so the only rate-limit key is `(client IP, name)`, currently 100 requests per hour per pair. An attacker with many addresses forces one 3.8 s proof per request. The variable-base secp256k1 multiplication is 58 % of the circuit and has no cheap fix.
- The registry pins the verifier as an immutable. Every circuit change forces a registry redeploy.

### 1.2 Background: why resolution needs a proof at all

The v1 salt is a hash of the Diffie–Hellman point `userPublicKey · a · k`. If the resolver published the point itself, a sender could multiply it by `k⁻¹ · k'` and obtain the salt of every other index `(day', nonce')`. One response would expose all of the recipient's deposit addresses. The hash blocks this "unwinding" attack, but a verifier cannot check a hash of a secret point without a SNARK. v1 is a discrete-log-equality proof hidden inside sha256.

Without a pairing, no sigma protocol can replace the SNARK. The verifier must see the shared point to check it, and any public tweak `k` can be inverted. Hashing the index to a curve point instead of a scalar blocks inversion. But on secp256k1 the recipient can then no longer reach the shared point from `b` alone, because there is no bilinear map.

A pairing solves both problems. Bilinearity lets the registry combine the resolver's contribution `[a]P` with the recipient's public key `[b]g₂` into `e(P, g₂)^(ab)` without knowing `a` or `b`. Hashing the index to `P` with a random-oracle hash-to-curve function hides the discrete log of `P`, so `V = [a]P` cannot be re-targeted to another index. The recipient reaches the same value as `e(P, [b]A₂)`.

### 1.3 Goals

- Reduce the resolver's per-resolution work to a few milliseconds of curve arithmetic, with no prover and negligible memory.
- Keep resolution trustless. The registry accepts a SIPA only if it derives from the registered keys of the named recipient and its resolver, for a bounded index.
- Keep self-recovery: the recipient finds every SIPA for a bounded index space from its own secrets, without the resolver.
- Keep the hiding property: an L1 observer cannot link a SIPA to the recipient's name or L2 address.
- Use only the EVM precompiles that exist today (`0x05` modexp, `0x06`–`0x08` BN254) and no new trusted party.
- Make every byte string that any two implementations hash identical, and prove it with shared test vectors.
- Delete the resolver circuit, the prover and the pinned verifier.

### 1.4 Non-goals

- Hiding the derived scalars from the sender or the sender's L1 node. v1 does not hide them either ([sipa.md](./sipa.md), trust model).
- Changing deposit, sweep, relayer or pool economics.
- Implementing the recipient wallet and the recovery kit. This document specifies their algorithms; the implementation is tracked separately.
- Migrating v1 registry records automatically. Users and resolvers re-register.
- Constant-time resolver arithmetic in the first cutover. See [open question 4](#14-open-questions).

### 1.5 Requirements

This work has no PRD, so this section states the requirements the design is measured against.

- R1. The registry MUST return a SIPA only if it derives from the registered keys of the named recipient and its resolver. The derivation MUST use the index carried in the response.
- R2. The registry MUST enforce `nonce < MAX_NONCE` and the existing day window on-chain. Today the nonce bound lives only in the circuit.
- R3. A recipient who holds `b` and `stealthSecret` MUST be able to derive every SIPA for every `(day, nonce)` in the index space without resolver input.
- R4. A sender who holds any number of responses MUST NOT be able to compute the shared secret of any other index.
- R5. The gateway's per-request compute SHOULD stay below 50 ms on one core, with no prover process.
- R6. `resolveWithProof` MUST stay below 50,000,000 gas, the geth default `--rpc.gascap`, and SHOULD keep at least 4× headroom under it.
- R7. Every hashed transcript MUST use the canonical encodings of [section 6.2](#62-canonical-encodings), and every implementation MUST pass the shared vectors.
- R8. The cutover MUST NOT affect funds already deposited. v1 SIPAs stay sweepable and recoverable through the v1 registry and pool.

### 1.6 Decision log

| Date | Decision | Source |
| --- | --- | --- |
| 2026-08-18 | Proposal: replace the Honk proof with a DLEQ proof and one pairing. A study is approved, and a privacy review of the affected surfaces is requested. | Proposal |
| 2026-08-18 | Analysis of the first draft finds two gaps (no on-chain `nonce < MAX_NONCE`, no `B₂` subgroup check at signup); both are fixed in the revised specification. A DLEQ without a pairing is shown impossible. | Analysis |
| 2026-08-19 | Implementation approved. Fresh registry, no dual verification path, `day` and `nonce` become SIPA args, `MAX_NONCE` stays 1,000,000, structured Solidity pairing ported from noble-curves, recipient side out of the PR series. | Team decision |
| 2026-08-19 | Pairing library built and measured: 10.11 M gas without the G₂ subgroup check. The `0x08` precompile is confirmed to reject off-subgroup G₂ points. | Measurement |
| 2026-08-23 | Whole callback re-projected at 12–13 M gas, a 3× increase over v1, not a decrease. Recovery scan measured at 4.2× slower per candidate. | Measurement |
| 2026-08-25 | Poseidon2 in Solidity: one permutation, 78,729 gas. Spec revised with FF1 index allocation. | Measurement, spec revision |
| 2026-08-28 | This design document. | — |
| 2026-08-28 | DLEQ primitive implemented and measured: 46,503 gas per verification, and the Appendix A vector reproduces in TypeScript and Solidity. | Measurement, #615 |

## 2 Actors and trust model

| Actor | Holds | Learns per resolution | Trusted for |
| --- | --- | --- | --- |
| Recipient | `b`, `stealthSecret`, L2 account | Nothing new; derives everything from `(day, nonce)` | Its own keys |
| Resolver | `a`, `K_nonce_master`, gateway, watcher | Everything: `S`, both scalars, the SIPA | Liveness and broadcasting only, weakly (see below) |
| Sender wallet and its L1 node | Nothing secret | `V`, the DLEQ proof, `S`, both scalars, the SIPA, the recipient's name and L2 address | Nothing |
| Registry | Public keys of users and resolvers | — | Correctness of the on-chain checks (code) |
| Relayer | Nothing secret | SIPA args from the L2 broadcast log | Nothing; paid per sweep |
| Domain owner | EIP-712 signing key | — | Authorizing name claims (unchanged) |
| L1 observer | Chain data | SIPA args once a SIPA is deployed: commitment, recovery address, `day`, `nonce` | Nothing |

The resolver cannot steal funds, because the SIPA address commits to every parameter the sender approves by depositing. The resolver is trusted only to broadcast funded SIPAs on L2. If it does not, the recipient recovers with [section 6.13](#613-recipient-recovery-algorithm). The bounded index space is what makes recovery feasible, and R2 makes that bound trustless.

The sender's wallet and node learn the linkage between a SIPA and the recipient's L2 address. This is unchanged from v1. It is the reason the recipient commitment exists at all: the SIPA hides the recipient from L1 observers, not from the sender.

## 3 Design overview

### 3.1 One shared secret, three ways to reach it

Let `g₁` and `g₂` be the BN254 generators, `e: G₁ × G₂ → G_T` the optimal ate pairing, `a` the resolver's secret and `b` the recipient's secret. For a resolution index the parties compute:

```
P = HashToG1(msg)                    msg binds chain, registry, node, A₁, B₂, day, nonce
S = e(P, g₂)^(ab)                    the shared secret in G_T

resolver:   V = [a]P                 S = e(V, B₂)
registry:   V from the response      S = e(V, B₂), after checking log_P(V) = log_g₁(A₁)
recipient:  W = [b]A₂  (cached)      S = e(P, W)
```

All three equal `e(P, g₂)^(ab)` by bilinearity. From `S`:

```
gtBytes          = ser_gt(S)                                    384 bytes, fixed tower order
commitmentScalar = hash_to_scalar(gtBytes, r, DST_BN254)        BN254 scalar field
recoveryTweak    = hash_to_scalar(gtBytes, n, DST_SECP)         secp256k1 scalar field

recipientCommitment = poseidon2_hash_with_separator([commitmentScalar, l2Address], DOM_SEP__SECRET_HASH)
recoveryAddress     = address(stealthPublicKey + [recoveryTweak]G_secp256k1)
SIPA                = create2(recipientCommitment, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable, day, nonce)
```

```mermaid
flowchart LR
    subgraph RES["Resolver"]
        a["secret a"] --> V["V = [a]P"]
        P1["P = HashToG1(msg)"] --> V
        V --> S1["S = e(V, B2)"]
    end
    subgraph REG["Registry callback"]
        V2["V from response"] --> D["DLEQ: log_g1(A1) = log_P(V)"]
        D --> S2["S = e(V, B2)"]
    end
    subgraph REC["Recipient"]
        b["secret b"] --> W["W = [b]A2"]
        W --> S3["S = e(P, W)"]
    end
    S1 --> GT["gtBytes = ser_gt(S)"]
    S2 --> GT
    S3 --> GT
    GT --> CS["commitmentScalar = hash_to_scalar(gtBytes, r)"]
    GT --> RT["recoveryTweak = hash_to_scalar(gtBytes, n)"]
    CS --> RC["recipientCommitment = poseidon2(commitmentScalar, l2Address)"]
    RT --> RA["recoveryAddress = addr(stealthPk + [recoveryTweak]G)"]
    RC --> SIPA["SIPA = create2(args)"]
    RA --> SIPA
```

### 3.2 Why the base point is hashed from the index and both keys

If `P` were `[h]g₁` for a public scalar `h`, anyone could compute `V = [h]A₁` and the resolver would be unnecessary. `P` therefore comes from a random-oracle hash-to-curve function ([RFC 9380](https://www.rfc-editor.org/rfc/rfc9380.html) `hash_to_curve`, never `encode_to_curve`), so its discrete log is unknown to everyone.

`msg` includes the recipient's key `B₂`. If `P` depended only on `(day, nonce)`, one user's `V` would pair with every other user's `B₂` and expose all of their secrets at that index. `msg` also includes the chain id, the registry address, the ENS node and `A₁`. A response is therefore bound to one deployment and one pair of registry records.

### 3.3 Why the resolver proves `V`

The registry cannot compute `[a]P` itself. Without a proof, a hostile resolver could publish an arbitrary `V`. The registry would derive a well-formed SIPA from it, and the sender would deposit. The recipient could never find the funds, because `e(V, B₂)` would not equal `e(P, [b]A₂)`. The Chaum–Pedersen proof `π = (c, z)` shows `log_g₁(A₁) = log_P(V)`, which ties `V` to the registered `A₁`. A signup-time pairing check `e(A₁, g₂) = e(g₁, A₂)` ties `A₁` to the `A₂` the recipient uses.

[Alternative D](#9-alternatives-considered) replaces the DLEQ with a direct pairing check against `A₂` and is left to the approvers.

### 3.4 Why the nonce is permuted

`day` and `nonce` become SIPA creation args, so they are public once a relayer deploys the SIPA. Sequential nonces would let an observer read the resolver's issuance counter for a name, detect activity patterns and monitor funded but unclaimed addresses. The resolver therefore encrypts its per-`(node, day)` counter with FF1 format-preserving encryption under a per-day key. FF1 is a permutation of the six-digit domain `[0, 999999]`. One million counters give one million distinct nonces, with no collision handling and no used-nonce table. A new day gets an independent key, so nonces from two days do not reveal relative counter positions.

### 3.5 Resolution sequence

```mermaid
sequenceDiagram
    participant W as Sender wallet
    participant N as Sender L1 node
    participant R as AccountRegistry
    participant G as Resolver gateway
    W->>N: eth_call resolve(name, addr(node))
    N->>R: resolve
    R-->>W: revert OffchainLookup(url, callData, resolveWithProof, extraData = node)
    W->>G: GET url/registry/callData.json
    G->>G: allocate counter, nonce = FF1(counter)
    G->>G: P = HashToG1(msg), V = [a]P, S = e(V, B2)
    G->>G: scalars, commitment, recovery address, SIPA, DLEQ proof
    G-->>W: 224-byte response
    W->>N: eth_call resolveWithProof(response, extraData)
    N->>R: resolveWithProof
    R->>R: decode, nonce bound, day window, recompute P
    R->>R: verify DLEQ, S = e(V, B2), scalars, commitment, recovery address
    R->>R: require computed SIPA == expectedSIPA
    R-->>W: SIPA address
```

The request side of the CCIP flow is unchanged. Only the response bytes and the callback's checks change.

### 3.6 What changes and what does not

| Surface | v1 | v2 |
| --- | --- | --- |
| Recipient keys in the registry | secp256k1 `publicKey` | secp256k1 `stealthPublicKey` (same key, renamed) + BN254 G₂ `B₂` |
| Resolver keys in the registry | secp256k1 `publicKey` | BN254 G₁ `A₁` + G₂ `A₂`, checked consistent at signup |
| Shared secret | `sha256(userPk · a · k)` | `e(P, g₂)^(ab)` serialized to 384 bytes |
| Salt-like value | `sharedSecretSalt` (one field) | `commitmentScalar` (mod `r`) and `recoveryTweak` (mod `n`) |
| Proof | Honk proof, 12 public inputs | `(V, c, z)` DLEQ, 224-byte response |
| On-chain verification | `IVerifier.verify` | hash-to-curve, DLEQ, pairing with output, Poseidon2, ecrecover-as-ecmul |
| Nonce | sequential counter per `(user, day)` | FF1 permutation of a counter per `(node, day)` |
| `nonce < MAX_NONCE` | circuit | registry |
| SIPA args | six | eight: `day` and `nonce` added |
| L2 broadcast | `shared_secret_salt` in the note, five fields in the log | `day`, `nonce` in the note, seven fields in the log |
| Recipient commitment, deposit message, token `store_deposit` | `poseidon2(salt, l2Address)` | same function, fed `commitmentScalar` |
| Recovery address | `pk + [salt]G` | `stealthPk + [recoveryTweak]G` |
| Deposit, sweep, pool, relayer economics | — | unchanged |

## 4 Interface

### 4.1 Registry records

```solidity
struct K1Point { uint256 x; uint256 y; }          // secp256k1, unchanged
struct G1Point { uint256 x; uint256 y; }          // BN254 G₁
struct G2Point { uint256 xIm; uint256 xRe; uint256 yIm; uint256 yRe; } // BN254 G₂, EIP-197 order

struct User {
    bytes32 nameHash;
    bytes32 l2Address;          // canonical scalar, `l2Address < r`
    uint256 rollupVersion;
    K1Point stealthPublicKey;   // recovery-address base; v1 `publicKey`
    G2Point publicKey;          // B₂ = [b]g₂, shared-secret derivation
    address resolver;
}

struct Resolver {
    G1Point publicKeyG1;        // A₁ = [a]g₁, the DLEQ statement
    G2Point publicKeyG2;        // A₂ = [a]g₂, the recipient's derivation
    bytes32 l2Address;
    string url;
    IDepositPool depositPool;
    IDepositFeeStore depositFeeStore;
}
```

The `verifier` immutable and its constructor argument disappear. Field-level change events follow the existing convention: `UserPublicKeyChange` splits into `UserStealthPublicKeyChange` and `UserBn254PublicKeyChange`; `ResolverPublicKeyChange` carries both new points.

### 4.2 Registration checks

`userSignup` and `updateUserPublicKey` check:

1. `stealthPublicKey` is a valid secp256k1 point (existing `_isValidPublicKey`).
2. `B₂` is canonical, on the twist, not infinity and in the order-`r` subgroup. The check is one `0x08` precompile call with the single pair `(g₁, B₂)`, with a bounded gas stipend: a failing `0x08` call consumes all forwarded gas. The boolean result is ignored; a successful call proves validity.
3. `l2Address < r`. Today nothing bounds it, because the circuit only compared it against a public input. The registry now hashes it, and `Poseidon2.hash3` reverts on a non-canonical input.

`resolverSignup` and `updateResolverPublicKey` check:

1. `A₁` is canonical, on the curve and not infinity (`Pairing.requireG1`).
2. `A₂` is valid as in user check 2.
3. `e(A₁, g₂) = e(g₁, A₂)`, as one `0x08` call with the two pairs `(A₁, g₂)` and `(−g₁, A₂)`.

A key change affects future resolutions only. Deployed SIPAs commit to their args, and a recipient who rotates `b` must keep the old `b` to recover SIPAs issued under it.

### 4.3 CCIP request and response

The `resolve` side is unchanged: `OffchainLookup(address(this), [url], callData, resolveWithProof.selector, abi.encode(nameHash))`.

The gateway response is exactly 224 bytes:

```solidity
abi.encode(uint256 Vx, uint256 Vy, uint256 c, uint256 z, uint32 day, uint32 nonce, address expectedSIPA)
```

`resolveWithProof(bytes response, bytes extraData)` keeps its signature and return value. Its checks are listed in [section 6.11](#611-registry-callback).

### 4.4 SIPA creation args

```solidity
struct Args {
    bytes32 recipientCommitment;
    address recoveryAddress;
    uint256 rollupVersion;
    IDepositPool depositPool;
    address depositFeeStore;
    bool resweepable;
    uint32 day;      // new: the resolution index, so the recipient can rederive without a scan
    uint32 nonce;    // new
}
```

`SIPAFactory.computeSIPA`, `SIPAFactory.deploy`, `AccountRegistry.predictSIPA` and `AccountRegistry.deploySIPAContract` gain the two parameters. The `@oxide/l1-contracts` TypeScript wrapper `predictSIPA` follows.

### 4.5 L2 broadcast

The resolver broadcasts a funded SIPA as today, with a new note layout and two more log fields:

```rust
struct SIPANote {
    day: u32,
    nonce: u32,
    resweepable: bool,
}

// broadcast log: [recipient_commitment, recovery_address, deposit_pool, deposit_fee_store, resweepable, day, nonce]
```

The note carries the index instead of a salt. The recipient recomputes `S` with one pairing and derives everything else. A malformed note cannot mislead it: the index either yields a funded SIPA or it does not. The relayer reads the seven log fields and computes the same CREATE2 address. `store_deposit` on the token is unchanged; the wallet passes `commitmentScalar` where it passed `shared_secret_salt`. [Open question 3](#14-open-questions) covers a fatter note that spares the wallet a pairing on the happy path.

### 4.6 Recipient wallet and recovery kit

The wallet needs a BN254 secret `b` in `[1, r − 1]` and registers `B₂ = [b]g₂`. It derives every SIPA from a note or from a scan with [section 6.13](#613-recipient-recovery-algorithm). The happy path needs one hash-to-curve and one pairing per note. The scan path precomputes `W = [b]A₂` once and repeats hash-to-curve plus one pairing per candidate. This repository holds the reference happy path in `yarn-project/scripts/src/lib/sync_deposits.ts` and the note reader in `yarn-project/oxide-client/src/broadcaster.ts`; it holds no recovery-kit implementation today.

### 4.7 Resolver configuration

| Secret | Type | Use | Notes |
| --- | --- | --- | --- |
| `a` | BN254 scalar in `[1, r − 1]` | `V = [a]P`, DLEQ witness | Replaces `OXIDE_RESOLVER_PRIVATE_KEY` (secp256k1). At startup the service checks `[a]g₁ = A₁` and `[a]g₂ = A₂` against the registry and refuses to serve on mismatch. |
| `K_nonce_master` | 32 uniform bytes | HKDF input for the per-day FF1 keys | Independent of `a`. Never used as an FF1 key directly. Rotation resets the nonce permutation; the stored `dayKeyId` blocks reuse of a day's counter under a different key. |

The store's `nonces` table changes key from `(user_address, day)` to `(node, day)` and gains `next_counter` and `day_key_id`. Resolution records gain nothing: `day` and `nonce` are already stored.

## 5 Implementation

### 5.1 Registry callback

```solidity
function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    bytes32 node = abi.decode(extraData, (bytes32));
    (User storage user, Resolver storage resolver) = _loadResolutionRecords(node); // existing: records + rollup version

    Response memory r = _decodeResponse(response); // exactly 224 bytes, zero padding, canonical ranges, nonce < MAX_NONCE
    _requireDayInWindow(r.day);                    // existing ±30 min grace

    bytes memory msg_ = _indexMessage(node, resolver.publicKeyG1, user.publicKey, r.day, r.nonce); // 284 bytes
    uint256[2] memory p = HashToG1.hashToG1(msg_, DST_INDEX);
    Pairing.requireG1(r.v);

    bytes memory ctx = _proofContext(msg_, p, r.v, r.expectedSIPA); // 432 bytes
    _verifyDleq(ctx, resolver.publicKeyG1, p, r.v, r.c, r.z);       // four 0x07 calls, two 0x06 calls, one hash_to_scalar

    bytes memory gt = Pairing.pairingSerialized(r.v, user.publicKey); // 384 bytes; B₂ was subgroup-checked at signup
    uint256 commitmentScalar = _hashToScalar(gt, R, DST_BN254);
    uint256 recoveryTweak = _hashToScalar(gt, SECP256K1_N, DST_SECP);

    bytes32 commitment = bytes32(Poseidon2.hashWithSeparator(DOM_SEP__SECRET_HASH, commitmentScalar, uint256(user.l2Address)));
    address recovery = _deriveRecoveryAddress(user.stealthPublicKey, recoveryTweak); // existing ecrecover-as-ecmul

    address sipa = SIPAFactory.computeSIPA(sipaImplementation, commitment, recovery, user.rollupVersion,
        address(resolver.depositPool), address(resolver.depositFeeStore), true, r.day, r.nonce);
    if (sipa != r.expectedSIPA) revert Errors.AccountRegistry__SIPAMismatch(r.expectedSIPA, sipa);
    return abi.encode(sipa);
}
```

`_deriveRecoveryAddress` already computes `pk + [salt]G` with one `ecrecover` (AccountRegistry.sol, "ecrecover-as-ecmul"), so on-chain secp256k1 arithmetic is not a new cost. `recoveryTweak = 0` is a valid input to it, as `salt = 0` is today.

### 5.2 Library topology

The pairing, hash-to-curve and Poseidon2 code cannot live inside `AccountRegistry`. The registry is already near the EIP-170 limit, which is why `SIPAFactory` is a linked library. All three are Solidity libraries with `public` entry points, deployed once and linked, so calls are `DELEGATECALL`s into stateless code:

| Library | Source | Deployed size (forge, 2026-08-28) | Measured gas |
| --- | --- | --- | --- |
| `bn254/Pairing.sol` (+ `Fp`, `Fp2`, `Fp6`, `Fp12`) | ported from noble-curves 1.9.7 | 11,496 B | `pairing` 11,748,874; `pairingSerialized` 11,752,293 |
| `bn254/HashToG1.sol` + `rfc9380/ExpandMsgXmd.sol` | byte-identical with gnark-crypto v0.21.0 | 3,167 B | `hashToG1` 27,911–47,390 over the gnark vectors, median 37,464 |
| `poseidon2/Poseidon2.sol` | ported from barretenberg `crypto/poseidon2` | 5,256 B | `hashWithSeparator` 78,729 |

The registry itself keeps the DLEQ verification, the response decoding, the transcript builders and the orchestration. If the registry runs out of code space, the DLEQ verifier moves into a fourth library. The deploy records every library address in `DeploymentEnvContracts`, as it does for `SIPAFactory` and `ZKTranscriptLib` today, so `forge verify --libraries` works.

The pairing is structured Solidity, not Yul. Profiling showed the gas is Solidity overhead, not modular arithmetic: one `mulmod` costs 82 gas and an inline Fp2 product 502. `unchecked` subtraction and unrolled Fp6 loops took the pairing from 12.81 M to 10.11 M. If the `eth_call` budget ever needs them, four levers remain:

- skip the in-library G₂ subgroup check for stored keys (−1.64 M);
- a NAF cyclotomic exponent (~−10 %);
- Yul for the Fp2 arithmetic;
- residue-witness final exponentiation hints (~−35–40 %).

### 5.3 Gateway

`computeResolveResponse` in `yarn-project/resolver-service/src/gateway.ts` replaces the proof with [section 6.12](#612-resolver-algorithm). The rate limiter, the watcher-cursor check, the registry reads and the resolution record are unchanged. `@oxide/resolver-proof` is deleted, and with it the native `acvm`, the CRS and the prover threads from the Lambda image. The Lambda memory can drop from 5,307 MB to the minimum that fits Node.

The response is deterministic for a fixed `(a, counter)`: RFC 6979 fixes the DLEQ nonce and FF1 fixes the nonce. A retried request after a crash consumes a new counter, because the counter commits before the response is built.

The derivation code lives in `@oxide/resolver-lib`, which already holds `bn254.ts`, `hash_to_g1.ts`, `encodings.ts`, `ff1.ts` and `resolution_index.ts`. The DLEQ prover and the v2 `resolution.ts` are the remaining pieces. Each TypeScript module is the reference that generates the fixture vectors the Solidity tests read.

### 5.4 Watcher, broadcaster, relayer

The watcher is unchanged: it scans token transfers into unfunded SIPAs and flips them to funded. The broadcaster passes `(recipient, day, nonce, recovery_address, deposit_pool, deposit_fee_store, resweepable)` to `broadcast_sipa`, which stores the note and emits the seven-field log. The relayer decodes the seven fields, computes the SIPA with the eight args and calls `deploySIPAContract` with them before sweeping.

### 5.5 Resolution index allocation

The allocator in `yarn-project/resolver-lib/src/resolution_index.ts` implements [section 6.5](#65-resolution-index-allocation). The store gives it a durable, atomically incremented counter per `(node, day)` and the stored `dayKeyId`. The Postgres store already does a single-statement upsert-increment for the v1 counter; the v2 row adds the key id check. LMDB keeps the single-process path for dev and e2e.

## 6 Protocol specification (normative)

This section is the normative content. Where it and the prose sections disagree, this section wins.

### 6.1 Notation and constants

| Symbol | Value |
| --- | --- |
| `p` | `21888242871839275222246405745257275088696311157297823662689037894645226208583`, the BN254 base field modulus |
| `r` | `21888242871839275222246405745257275088548364400416034343698204186575808495617`, the BN254 scalar field modulus and the order of G₁, G₂ and G_T's subgroup |
| `n` | `0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141`, the secp256k1 group order |
| `g₁` | `(1, 2)` |
| `g₂` | `x = 11559732032986387107991004021392285783925812861821192530917403151452391805634·i + 10857046999023057135944570762232829481370756359578518086990519993285655852781`, `y = 4082367875863433681332203403145435568316851327593401208105741076214120093531·i + 8495653923123431417604973247489272438418190587263600148770280649306958101930` (the EIP-197 generator) |
| `e` | the BN254 optimal ate pairing, with final exponentiation |
| `Fp2, Fp6, Fp12` | `Fp[i]/(i² + 1)`, `Fp2[v]/(v³ − (9 + i))`, `Fp6[w]/(w² − v)` |
| `MAX_NONCE` | `1_000_000` |
| `[k]P` | scalar multiplication; `‖` byte concatenation |

Domain separation tags, as exact US-ASCII bytes with no terminator:

| Name | Value |
| --- | --- |
| `DST_INDEX` | `SIPA-V2-BN254G1_XMD:SHA-256_SVDW_RO_` |
| `DST_BN254` | `SIPA-V2-BN254-SCALAR_XMD:SHA-256_RO_` |
| `DST_SECP` | `SIPA-V2-SECP256K1-SCALAR_XMD:SHA-256_RO_` |
| `DST_DLEQ` | `SIPA-V2-DLEQ-CHALLENGE_XMD:SHA-256_RO_` |

Labels for key derivation: `SIPA-V2-NONCE-HKDF-SALT-v1`, `SIPA-V2-NONCE-DAY-KEY-v1`, `SIPA-V2-NONCE-DAY-KEY-ID-v1`, `SIPA-V2-NONCE-FF1-TWEAK-v1`, `SIPA-V2-DLEQ-NONCE-v1`. The protocol version is carried by these strings; a new version MUST change them.

### 6.2 Canonical encodings

Concatenation means raw bytes with no ABI padding, offsets, length prefixes, compression flags or separators.

| Encoder | Bytes | Rule |
| --- | --- | --- |
| `u32(x)` | 4 | unsigned big-endian; reject values outside `[0, 2³² − 1]` |
| `u256(x)` | 32 | unsigned big-endian |
| `address20(x)` | 20 | the address bytes in display order; never left-padded inside a transcript |
| `node32(x)` | 32 | the raw ENS namehash bytes; not an integer |
| `scalar(x)` | 32 | `u256(x)` with `0 ≤ x < r`; reject non-canonical values, never reduce them |
| `fp(x)` | 32 | `u256(x)` with `0 ≤ x < p`; reject non-canonical values |
| `g1(X, Y)` | 64 | `fp(X) ‖ fp(Y)`; the point MUST satisfy `Y² = X³ + 3`; infinity in any representation is forbidden |
| `fp2(a·i + b)` | 64 | `fp(a) ‖ fp(b)`: imaginary coefficient first, as EIP-197 |
| `g2(X, Y)` | 128 | `fp2(X) ‖ fp2(Y)`; on the EIP-197 twist, in the order-`r` subgroup, not infinity |

Implementations MUST decode and validate before hashing. Re-serializing a decoded value MUST reproduce the input bytes.

### 6.3 Keys

| Key | Group | Holder | Role |
| --- | --- | --- | --- |
| `stealthPublicKey` | secp256k1 | user | recovery-address base |
| `B₂ = [b]g₂` | BN254 G₂ | user | shared-secret derivation |
| `A₁ = [a]g₁` | BN254 G₁ | resolver | DLEQ statement, `msg` and `ctx` binding |
| `A₂ = [a]g₂` | BN254 G₂ | resolver | recipient's derivation |

All four are public and stored in plaintext in the registry. The registry MUST validate them at registration as in [section 4.2](#42-registration-checks), including `e(A₁, g₂) = e(g₁, A₂)`.

### 6.4 Hash to G₁

`HashToG1(msg)` MUST be byte-identical with `bn254.HashToG1` of gnark-crypto v0.21.0. It is RFC 9380 `hash_to_curve` (the random-oracle variant, [RFC 9380 §3](https://www.rfc-editor.org/rfc/rfc9380.html#section-3)) with:

- curve `E/Fp: y² = x³ + 3`;
- `expand_message_xmd` with SHA-256 ([§5.3.1](https://www.rfc-editor.org/rfc/rfc9380.html#section-5.3.1)), `hash_to_field` with `m = 1`, `k = 128`, `L = 48`, `count = 2` ([§5.2](https://www.rfc-editor.org/rfc/rfc9380.html#section-5.2));
- the Shallue–van de Woestijne map ([§6.6.1](https://www.rfc-editor.org/rfc/rfc9380.html#section-6.6.1)) as gnark's `MapToCurve1`, with `Z = 1`;
- the identity as cofactor clearing (G₁ has cofactor one);
- `DST_INDEX`.

```
u[0], u[1] = hash_to_field(msg, 2, DST_INDEX)
P = MapToCurve1(u[0]) + MapToCurve1(u[1])
```

`msg` is exactly 284 bytes:

```
msg = u256(chainId) ‖ address20(registry) ‖ node32(node) ‖ g1(A₁) ‖ g2(B₂) ‖ u32(day) ‖ u32(nonce)
```

Implementations MUST NOT substitute `encode_to_curve`, try-and-increment, a scalar-derived point `[h]g₁`, or `abi.encodePacked` over dynamic values. A `P` equal to infinity MUST abort the resolution.

### 6.5 Resolution index allocation

The resolver holds `K_nonce_master`, 32 uniform bytes independent of every other key. For each UTC `day`:

```
deploymentSalt = SHA256(ASCII("SIPA-V2-NONCE-HKDF-SALT-v1") ‖ u256(chainId) ‖ address20(registry))
K_day    = HKDF-SHA256(IKM = K_nonce_master, salt = deploymentSalt, info = ASCII("SIPA-V2-NONCE-DAY-KEY-v1") ‖ u32(day), L = 16)
dayKeyId = SHA256(ASCII("SIPA-V2-NONCE-DAY-KEY-ID-v1") ‖ K_day)
T        = SHA256(ASCII("SIPA-V2-NONCE-FF1-TWEAK-v1") ‖ node32(node))
```

HKDF is [RFC 5869](https://www.rfc-editor.org/rfc/rfc5869.html). FF1 is the algorithm of [NIST SP 800-38G Rev. 1, second public draft](https://csrc.nist.gov/news/2025/comment-on-the-2nd-draft-of-sp-800-38g-rev-1), with AES-128 forward only, radix 10 and exactly six numerals. That draft requires a domain of at least one million, which the six-digit domain meets exactly. Implementations MUST use integer arithmetic and MUST NOT substitute FF3, FF3-1, a custom Feistel network, AES modulo `MAX_NONCE` or cycle walking.

One durable row per `(node32(node), day)` stores `nextCounter ∈ [0, MAX_NONCE]` and `dayKeyId`. Allocation is:

```
atomically:
    create the (node, day) row with nextCounter = 0 if absent
    require storedDayKeyId == dayKeyId          else fail NONCE_DAY_KEY_MISMATCH
    i = nextCounter
    if i == MAX_NONCE: fail NONCE_SPACE_EXHAUSTED
    if i >  MAX_NONCE: fail NONCE_STATE_CORRUPT
    nextCounter = i + 1                         (checked, non-wrapping)
    commit

nonce = integer(FF1-AES-128-ENCRYPT(K_day, T, radix = 10, digits6(i)))
```

`digits6(i)` is six integer numerals, most significant first, with leading zeros. The commit MUST precede the response, and a committed counter stays consumed if the response later fails. Rows of expired days MUST be deleted once the day is outside the acceptance window. Used-nonce tables MUST NOT be retained.

### 6.6 Shared secret and derived scalars

```
S       = e(V, B₂)  (registry, resolver)  =  e(P, [b]A₂)  (recipient)
gtBytes = ser_gt(S)
commitmentScalar = hash_to_scalar(gtBytes, r, DST_BN254)
recoveryTweak    = hash_to_scalar(gtBytes, n, DST_SECP)
```

`ser_gt` writes the Fp12 element after the final exponentiation as six `fp2` coefficients:

```
S  = c0 + c1·w,   c0 = c00 + c01·v + c02·v²,   c1 = c10 + c11·v + c12·v²
ser_gt(S) = fp2(c00) ‖ fp2(c01) ‖ fp2(c02) ‖ fp2(c10) ‖ fp2(c11) ‖ fp2(c12)      // 384 bytes
```

Every coefficient is canonical, non-Montgomery and fully reduced. An implementation MAY use any internal tower, but MUST convert to this tower and coefficient order before serializing.

`hash_to_scalar(msg, q, DST)` is RFC 9380 `hash_to_field` over the prime `q` with `expand_message_xmd`/SHA-256, `m = 1`, `k = 128`, `L = 48`, `count = 1`. A single SHA-256 digest reduced modulo `q` is not equivalent and MUST NOT be used. Zero outputs are valid.

### 6.7 Recipient commitment

```
recipientCommitment = poseidon2_hash_with_separator([commitmentScalar, l2Address], DOM_SEP__SECRET_HASH)
```

This is the Aztec protocol function of the deployed Aztec version, unchanged from v1. The sponge is `t = 4`, rate 3, and the separator is prepended, so the value is exactly one permutation: `perm([DOM_SEP__SECRET_HASH, commitmentScalar, l2Address, 3 << 64])[0]`. Inputs MUST be canonical scalars; the Solidity port reverts on `≥ r` instead of reducing.

### 6.8 Recovery address

```
Q = stealthPublicKey + [recoveryTweak]G_secp256k1
recoveryAddress = low 20 bytes of Keccak-256(u256(Q.x) ‖ u256(Q.y))
```

`recoveryTweak` is derived directly in `[0, n − 1]`; it MUST NOT be obtained by reducing `commitmentScalar`. If `Q` is infinity the resolution MUST abort and produce no SIPA. The recipient's recovery private key is `(stealthSecret + recoveryTweak) mod n`.

### 6.9 DLEQ proof

Public values `g₁, A₁, P, V`; witness `a`; statement `log_g₁(A₁) = log_P(V)`. The proof is the Chaum–Pedersen proof `π = (c, z)` made non-interactive with Fiat–Shamir.

The context is exactly 432 bytes:

```
ctx = u256(chainId) ‖ address20(registry) ‖ node32(node) ‖ g1(A₁) ‖ g2(B₂) ‖ g1(P) ‖ g1(V) ‖ u32(day) ‖ u32(nonce) ‖ address20(expectedSIPA)
```

The prover nonce `t` is [RFC 6979 §3.2](https://www.rfc-editor.org/rfc/rfc6979.html#section-3.2) with HMAC-SHA256, `q = r`, `x = a` and `h1 = SHA256(ASCII("SIPA-V2-DLEQ-NONCE-v1") ‖ ctx)`, taking the first candidate in `[1, r − 1]`. `SHA256(a ‖ ctx) mod r` MUST NOT be used.

```
T₁ = [t]g₁,  T₂ = [t]P
c  = hash_to_scalar(ctx ‖ g1(T₁) ‖ g1(T₂), r, DST_DLEQ)      // 560-byte message
z  = (t + c·a) mod r
```

The verifier rejects before hashing if `A₁`, `B₂`, `P` or `V` is invalid or infinity, or if `c ≥ r` or `z ≥ r`. Then:

```
T₁' = [z]g₁ − [c]A₁,  T₂' = [z]P − [c]V          // reject if either is infinity
accept iff hash_to_scalar(ctx ‖ g1(T₁') ‖ g1(T₂'), r, DST_DLEQ) == c
```

`c = 0` and `z = 0` are valid. The prover MUST NOT regenerate `t` because of them. The prover MUST self-verify before responding.

### 6.10 Response encoding

The gateway returns exactly 224 bytes, `abi.encode(uint256 V.x, uint256 V.y, uint256 c, uint256 z, uint32 day, uint32 nonce, address expectedSIPA)`. The `uint32` and `address` words MUST have zero upper padding. Decoders MUST require the exact length, zero padding, canonical ranges and a valid non-infinity `V`. ABI words MUST NOT be copied into a transcript; the encoders of [section 6.2](#62-canonical-encodings) apply.

### 6.11 Registry callback

Authoritative inputs: `chainId = block.chainid`, `registry = address(this)`, `node` from `extraData`, `A₁` from the resolver record, `B₂`, `l2Address` and `stealthPublicKey` from the user record. Only `V`, `c`, `z`, `day`, `nonce` and `expectedSIPA` come from the response.

1. Require the response to be exactly 224 bytes and decode it. Require zero padding, `V.x, V.y < p`, `c, z < r`, `day < 2³²` and `nonce < MAX_NONCE`.
2. Load the user record under `node` and its resolver record. Reject a missing record and a rollup version mismatch (existing `_loadResolutionRecords`).
3. Require `day` inside the existing ±30 minute window.
4. Rebuild the 284-byte `msg` and compute `P = HashToG1(msg)`. Reject infinity.
5. Validate `V` as a canonical, on-curve, non-infinity G₁ point.
6. Build the 432-byte `ctx` and verify the DLEQ proof.
7. Compute `S = e(V, B₂)` with final exponentiation and `gtBytes = ser_gt(S)`.
8. Derive `commitmentScalar` and `recoveryTweak`.
9. Compute `recipientCommitment` from `commitmentScalar` and the stored `l2Address`.
10. Compute `Q` and `recoveryAddress` from `recoveryTweak` and the stored `stealthPublicKey`. Abort on infinity.
11. Compute the SIPA with the eight args and require equality with `expectedSIPA`.

No value derived only from the response may bypass these comparisons.

### 6.12 Resolver algorithm

1. Read the user and resolver records for `node` from the registry. Reject missing, inactive or version-incompatible records.
2. Select `day` from the latest L1 block timestamp, as today.
3. Derive `K_day`, `dayKeyId` and `T`; allocate the counter and compute `nonce` ([section 6.5](#65-resolution-index-allocation)).
4. Build `msg`, compute `P`. Abort on infinity.
5. Compute `V = [a]P`. Abort on infinity.
6. Compute `S = e(V, B₂)`, `gtBytes`, both scalars, `recipientCommitment`, `Q` and `recoveryAddress`. Abort if `Q` is infinity.
7. Compute `expectedSIPA` with the eight args.
8. Build `ctx`, derive `t`, compute `(c, z)`, self-verify.
9. Persist the resolution record, then return the 224-byte response.

Startup and every key reload MUST check `[a]g₁ = A₁` and `[a]g₂ = A₂` against the registry.

### 6.13 Recipient recovery algorithm

Inputs:

- `chainId`, `registry` and `node`;
- the recipient secrets `b` and `stealthSecret`;
- the recipient record: `B₂`, `l2Address`, `stealthPublicKey`;
- the resolver record: `A₁`, `A₂`;
- a candidate `(day, nonce)`, and optionally an observed SIPA address.

1. Require `1 ≤ b < r`, `1 ≤ stealthSecret < n`, `day < 2³²`, `nonce < MAX_NONCE`.
2. Require `[b]g₂ = B₂` and `[stealthSecret]G = stealthPublicKey`.
3. Compute `W = [b]A₂` once per `(b, A₂)`. Require it non-infinity and in the subgroup. Miller-loop line data for `W` MAY be precomputed and reused.
4. Per candidate: build `msg`, compute `P`, `S = e(P, W)`, `gtBytes`, both scalars, `recipientCommitment`.
5. `recoveryPrivateKey = (stealthSecret + recoveryTweak) mod n`, `Q = [recoveryPrivateKey]G`. Skip the candidate if the key is zero or `Q` is infinity. Require `Q = stealthPublicKey + [recoveryTweak]G`.
6. Compute the SIPA with the eight args. Compare with the observed address if one was given.

A note-driven wallet runs steps 3–6 for the note's `(day, nonce)`. A scan runs them for every `nonce` of each plausible `day`. Secret material MUST NOT leave the recovery workflow or appear in logs.

## 7 Security considerations

### 7.1 Assets and goals

- Funds in SIPAs. Goal: only the recipient (recovery key) or a sweep into the recipient's L2 commitment can move them. Unchanged from v1; the SIPA contract does not change semantics.
- The link between a SIPA and the recipient's name or L2 address. Goal: hidden from L1 observers.
- Findability. Goal: the recipient can find every funded SIPA without the resolver (R3).
- The resolver's secrets `a` and `K_nonce_master`, and the recipient's `b`.

### 7.2 Threats in scope

| Threat | Adversary | Mitigation |
| --- | --- | --- |
| Unwinding: one response reveals other indices' secrets | sender, L1 node | `P` is hashed from the index with a random-oracle map; its discrete log is unknown ([§3.2](#32-why-the-base-point-is-hashed-from-the-index-and-both-keys)) |
| Cross-user reuse of `V` at one index | sender | `msg` binds `B₂` and `node`; a `V` for one user pairs meaninglessly with another's key |
| Cross-deployment replay | sender | `msg` and `ctx` bind `chainId` and `registry`; DSTs carry the protocol version |
| Unfindable SIPA: resolver publishes a `V` not equal to `[a]P` | resolver | DLEQ proof against the registered `A₁` |
| Unfindable SIPA: `A₁` and `A₂` under different scalars | resolver | `e(A₁, g₂) = e(g₁, A₂)` at signup |
| Unfindable SIPA: huge `nonce` outside the scan space | resolver | `nonce < MAX_NONCE` enforced by the registry (R2) |
| Off-subgroup `B₂` gives a pairing value the recipient cannot reproduce | user misconfiguration, attacker registering for a victim | `0x08` validation at signup; the precompile rejects off-subgroup G₂ points (verified on REVM) |
| Non-canonical or malformed response accepted | sender | exact 224-byte length, zero padding, range checks, point validation, no reduction of received values |
| Tower or serialization mismatch between registry and resolver | implementation | fixed `ser_gt` tower and order; TypeScript reference generates the fixtures the Solidity tests read; every intermediate byte string is compared in CI |
| Counter reuse after a restore or key rotation | operator error | `dayKeyId` stored per row; mismatch fails closed; commit before response |
| Ordering and volume leak through public nonces | L1 observer | FF1 permutation under a per-day key ([§3.4](#34-why-the-nonce-is-permuted)) |
| Nonce exhaustion griefing (one name, one day) | attacker with many IPs | per-`(IP, name)` token bucket, as today; a global per-name issuance cap is recommended ([open question 2](#14-open-questions)) |
| Sender's node refuses the callback (`eth_call` gas cap) | provider policy | 10.3–12.0 M projected against a 50 M geth default; measure hosted providers before cutover ([§8](#8-performance-and-cost)) |
| Timing side channel on `[a]P` | remote attacker | not mitigated by proving noise anymore; constant-time native arithmetic recommended ([open question 4](#14-open-questions)) |
| Secret leakage through logs, traces, crash dumps | operator | never log `a`, `b`, `t`, `K_nonce_master`, `K_day` |

### 7.3 Threats out of scope

- A compromised resolver host. It already holds `a` and sees every resolution in v1.
- A compromised recipient wallet. It holds `b` and `stealthSecret`.
- Malicious L1 consensus, and a BN254 discrete-log break. BN254 offers roughly 100-bit security against known attacks, the same assumption the whole Aztec stack makes.
- Denial of service against the registry contract itself; `resolveWithProof` is a view function.

### 7.4 Residual risks and unchanged exposures

- The sender and the sender's L1 node learn `S`, both scalars and the SIPA-to-recipient link. v1 exposes the salt in the same way ([sipa.md](./sipa.md), trust model). Hiding the salt from the sender is possible only with a zero-knowledge proof, and this design forecloses that path while it is in use.
- Deployed SIPA args now reveal `(day, nonce)`. `day` was inferable from deposit timing already; `nonce` reveals nothing about ordering because of FF1.
- Key rotation: rotating `a` or `b` changes every future SIPA and leaves past SIPAs recoverable only with the old key. Wallets and the resolver must retain key history.
- `pairingUnchecked` for stored keys is safe only because signup validates `B₂`. A registry bug that lets an invalid `B₂` in would make every resolution for that user unfindable, not steal funds.
- A wrong `ser_gt` on either side is accepted on-chain and only surfaces when a recipient cannot rederive its scalars. The differential vectors are the only guard; they are load-bearing.
- The nonce space is 1,000,000 per name per day. Without a per-name cap, exhaustion costs an attacker roughly 10,000 IP-hours at the current 100 requests per hour per `(IP, name)`.

## 8 Performance and cost

### 8.1 Resolver

| Metric | v1 (measured) | v2 |
| --- | --- | --- |
| Compute per resolution | 2.9 s prove at 3 threads (bb 5.0.0) + ~0.5 s witness; 3.62 s prove on bb 5.2-nightly | ~28 ms in `@noble/curves` (node 24, one EPYC 7R13 core): 3 G₁ multiplications at 1.09 ms, hash-to-curve, one pairing at 23.0 ms. ~1–2 ms with a native pairing (projected) |
| Memory | hundreds of MB; 5,307 MB Lambda for 3 vCPUs | negligible |
| Response | kilobytes (proof + 12 public inputs) | 224 bytes |
| Determinism | deterministic per `(user, day, nonce)` | deterministic per `(a, counter)` |

The "< 30 ms" headline requires a wasm or native pairing on the gateway. `@noble/curves` alone gives about 30 ms of pure crypto and is not constant-time.

### 8.2 Registry callback gas

| Component | Gas | Basis |
| --- | --- | --- |
| Decode, range checks, record loads, `rollupVersion()` call | ~40 k | estimate; user record grows from 6 to 10 slots |
| `HashToG1.hashToG1` | 28–47 k, median 37 k | measured over the gnark vectors |
| DLEQ verification | 46.5 k | measured (`Dleq.t.sol`): 4 × 6,000 (`0x07`) + 2 × 150 (`0x06`, [EIP-1108](https://eips.ethereum.org/EIPS/eip-1108)) + `hash_to_scalar` over 560 bytes + memory |
| `Pairing.pairingSerialized` | 11,752,293 with the in-library G₂ subgroup check; ~10.11 M without | measured |
| Two `hash_to_scalar` over 384 bytes | ~3 k | estimate |
| `Poseidon2.hashWithSeparator` | 78,729 | measured |
| Recovery address (`ecrecover`) | ~3 k | existing code path |
| `SIPAFactory.computeSIPA` | ~5 k | existing code path |
| Total | ~10.3 M (subgroup check at signup only) or ~12.0 M (check on every call) | projected; PR 6 measures the whole callback |

v1 measures 3.85 M. v2 is a 2.7–3.1× increase. The call is a view call, so the cost is the sender's node's CPU time, not fees. The risk is the provider's `eth_call` cap: geth defaults to 50 M (`--rpc.gascap`), which leaves 4.2–4.8× headroom. Hosted providers set their own caps and must be measured before the cutover.

Signup costs more. The `B₂` validation adds roughly 79 k gas (one `0x08` pair). The resolver's `A₁`/`A₂` consistency check adds 113 k (two pairs), and four new storage slots add 88 k.

### 8.3 Recipient

| Metric | v1 | v2 |
| --- | --- | --- |
| Happy path per note | one secp256k1 multiplication + two sha256 | one hash-to-curve + one pairing (23 ms in `@noble/curves`) |
| Scan per candidate, one core | 5.89 ms (`@noble/curves`) | 23–25 ms (`@noble/curves`), 4.2× slower; ~1 ms with a native pairing |
| Full day, 1,000,000 candidates | 98 min (`@noble/curves`); ~30 s in wasm per [sipa.md](./sipa.md) | 6.4 h (`@noble/curves`); ~17 min with a native pairing |

The index in the note removes the scan from the happy path. The scan remains the worst case for an unswept SIPA under a hostile resolver with no sender help. A global per-name issuance cap would allow a smaller `MAX_NONCE` and shrink this window ([open questions 2 and 7](#14-open-questions)).

## 9 Alternatives considered

| # | Alternative | Outcome |
| --- | --- | --- |
| A | Keep the SNARK and optimize it | Rejected. GLV on the variable-base multiplication saves 19 % of gates (prototype); a 10 GB / 6-thread Lambda takes proving from 2.88 s to 1.79 s; precomputing the next-nonce proof per active user serves cache hits at zero latency. Together they leave ≥ 1 s per uncached proof, so the request/compute asymmetry stays at three orders of magnitude. |
| B | A sigma protocol on secp256k1, no pairing | Impossible. The verifier must see the shared point, and a public scalar tweak can be inverted (unwinding). Hashing the index to a point isolates indices but removes the recipient's derivation, because secp256k1 has no bilinear map. |
| C | User-certified resolution book | Rejected by the team, 2026-08-19. The wallet pre-signs a Merkle root over `(day, nonce, commitment, recoveryAddress)` grids and the registry checks one leaf and one `ecrecover`. No new on-chain cryptography and the salt leaves the response, but the wallet must stay live to replenish grids, correctness trust moves to the wallet, and a per-day burst ceiling appears. |
| D | Replace the DLEQ with a pairing check `e(V, g₂) · e(−P, A₂) = 1` through the `0x08` precompile | Open, for the approvers. `V = [a]P` is then a BLS signature on `msg` under `A₂`, and the check is standard BLS verification. It removes `A₁`, the signup consistency check, RFC 6979, the challenge transcript and the DLEQ vectors; the response shrinks to 160 bytes; the resolver does one G₁ multiplication instead of three. It costs ~113 k gas per call instead of the measured 46.5 k, under 1 % of the callback. The specification chose the DLEQ; the DLEQ additionally binds `expectedSIPA`, `day` and `nonce` in its transcript, but the registry recomputes all of them from authoritative values, so that binding is redundant. |
| E | Scalar-derived base point `P = [h]g₁` | Rejected; insecure. Anyone computes `V = [h]A₁`. |
| F | `encode_to_curve`, try-and-increment or Poseidon-to-scalar hashing | Rejected. Non-uniform outputs or input-dependent running time, and no gnark compatibility. |
| G | Sequential nonces, or random nonces with collision retries | Rejected. Sequential nonces leak issuance counters once `(day, nonce)` is public. Random nonces need a used-nonce table and retries. FF1 is a permutation and needs neither. |
| H | Yul pairing, NAF exponent, residue-witness final exponentiation | Deferred. Structured Solidity was chosen for auditability; the measured overhead is Solidity, not arithmetic. These are the levers if the `eth_call` headroom proves insufficient. |
| I | Dual verification path (v1 and v2 in one registry) | Rejected. It doubles the trust surface and the code size under EIP-170, and a registry redeploy moves every SIPA address anyway, because `SIPAFactory` runs CREATE2 in the registry's context. |
| J | Hide the derived scalars from the sender | Foreclosed by this design. Only a zero-knowledge proof can hide the salt from the party running the callback, at roughly +50 % gates over v1. v1 does not hide it either. Recorded for the privacy review. |

## 10 Migration and rollout

### 10.1 What a fresh registry implies

- The Pool pins `ACCOUNT_REGISTRY` and `SIPA_IMPLEMENTATION` as immutables and rejects sweeps from any other registry's clones (`Pool._requireSIPACaller`). A v2 registry therefore needs a new Pool per rollup version. The existing `01-l1` step deploys and wires it, and the resolver record must point at it.
- Every SIPA address moves. `SIPAFactory` runs CREATE2 in the registry's context, so the new registry, the new SIPA implementation and the new args each change the address space. v1 SIPAs keep their addresses and stay sweepable through the v1 registry and pool, which are immutable and permissionless (R8).
- ENS points a name at one resolver contract. The cutover moment is the `setResolver` write that moves the domain to the new registry. A name that has not re-registered by then stops resolving until it does.

### 10.2 Order of operations

1. Deploy the libraries (`Pairing`, `HashToG1`, `Poseidon2`, `SIPAFactory`), then the new `AccountRegistry` with no verifier, then the new Pool bound to it. Record the library addresses for source verification.
2. Generate `a` and `K_nonce_master` for the resolver and store them beside the existing secrets. `resolverSignup` with `A₁`, `A₂`, the URL, the pool, the fee store and the L2 publishing account. Run the v2 watcher and gateway against the new store schema.
3. Re-register users. Each wallet derives `b` and obtains a fresh NameClaim from the domain owner. It then calls `userSignup` with `B₂` and its stealth key through the existing sponsored UserOp flow. Run this as a campaign before step 5.
4. Ship the recipient wallet that reads v2 notes and derives v2 SIPAs. This is a blocking dependency: a v2 deposit is spendable only by a wallet that can derive the v2 commitment.
5. Point the ENS domain at the new registry. Configure the relayer with the new registry and pool while it keeps the v1 pair for in-flight v1 SIPAs.
6. Delete the circuit, the prover package, the pinned verifier and their deploy steps. Rewrite [sipa.md](./sipa.md).

Rollback before step 6 is the reverse `setResolver` write. The v1 gateway must stay deployed until v2 is stable.

### 10.3 Sequence and status

| PR | Content | Status |
| --- | --- | --- |
| 1 | BN254 tower and pairing with output: `Fp`, `Fp2`, `Fp6`, `Fp12`, `Pairing`; TypeScript reference `bn254.ts`; fixtures | in review, #492 |
| 2 | Poseidon2 over BN254 in Solidity, pinned to bb's 25 vectors and the `main.nr` fixture | in review, #524 |
| 3 | `ExpandMsgXmd`, `HashToG1`; TypeScript reference; gnark vectors | in review, #533 |
| 3b | Resolution index allocation: FF1, HKDF day keys, canonical encoders; NIST and RFC vectors | in review, #552 |
| 4 | DLEQ prover (TypeScript) and verifier (Solidity), `HashToScalar`, RFC 6979 nonce, conformance vector and mutation tests | in review, #615 |
| 5 | Registry keys, signup checks, SIPA args with `day` and `nonce`, events, TypeScript wrappers; re-mapped onto #511/#526 | pending; depends on the alternative D decision |
| 6 | Wire `resolveWithProof`; gateway, store schema, broadcaster and log layout; relayer decoding; deploy plumbing for the libraries and the new Pool | pending |
| 7 | Delete `resolver_circuit`, `@oxide/resolver-proof`, the verifier and its deploy steps | pending |
| 8 | Rewrite [sipa.md](./sipa.md) from this document and the as-built code | pending |

Each primitive PR pins its byte-level conventions in a Solidity header comment and in the fixture's `notes` field; PR 8 lifts them into the documentation.

## 11 Change set

- L1 contracts
  - `AccountRegistry`: records, signup checks, callback, events, no verifier.
  - `SIPA` and `SIPAFactory`: two new args.
  - `Pool`: redeploy only.
  - New libraries under `src/periphery/lib/`; `Errors`.
- Noir
  - Delete `resolver_circuit`.
  - `sipa_broadcaster_contract`: note and log layout.
  - `oxide_lib/constants.nr`: DSTs are already added; `MAX_NONCE` stays.
  - `oxide_token_contract` and `oxide_token_lib` are unchanged.
- TypeScript
  - `resolver-lib`: v2 derivation and DLEQ. Index allocation, encodings, hash-to-curve and pairing exist.
  - `resolver-service`: gateway, store schema, broadcaster.
  - `resolver-proof`: deleted.
  - `l1-contracts` wrappers: `predictSIPA`, record types.
  - `oxide-client`: `SipaNote`.
  - `oxide-relayer`: log decoding, deploy args.
  - `scripts`: `register_name`, `sync_deposits`, `resolve_name`.
  - `end-to-end`.
- Deploy and infrastructure
  - `deployment_env_l1`: libraries, registry without verifier.
  - Per-version `01-l1`: Pool bound to the new registry.
  - Resolver gateway Lambda: drop the prover, `acvm` and CRS; shrink memory.
  - Secrets: `a`, `K_nonce_master`.
  - ENS resolver flip.
  - Source verification with `--libraries`.
- Documentation: this document, [sipa.md](./sipa.md), the resolver README, the resolver scorecard, a wallet integration note.
- External: the recipient wallet.

## 12 Test plan

| Layer | Tests | Oracle |
| --- | --- | --- |
| `expand_message_xmd`, `hash_to_field` | RFC 9380 vectors; DST length limits | RFC 9380 Appendix J, gnark |
| `HashToG1` | gnark vectors incl. every `MapToCurve1` branch, both `y` signs, infinity abort; `encode_to_curve` vectors must not match | gnark-crypto v0.21.0 |
| FF1, HKDF | NIST SP 800-38G samples; RFC 5869 vectors; domain and numeral bounds | NIST, RFC 5869 |
| Index allocation | permutation stays in domain, distinct counters give distinct nonces, two days uncorrelated, `dayKeyId` mismatch fails, concurrency, crash after commit, day transition, restore from a stale backup | property tests, store tests |
| Poseidon2 | bb's 25 vectors; the `main.nr` fixture triple; non-canonical input reverts | barretenberg, `@aztec/foundation` |
| Pairing and `ser_gt` | noble fixtures for Miller loop, final exponentiation, full pairing; bilinearity; off-curve, infinity, unreduced and off-subgroup rejections; 384-byte serialization order | noble-curves 1.9.7, bb |
| DLEQ | Appendix A vector accepted by TypeScript and Solidity; RFC 6979 intermediates (`h1`, `t`, `T₁`, `T₂`, `c`, `z`); the mutation list of Appendix A rejected | this document |
| Registry | signup checks (invalid points, off-subgroup `B₂`, inconsistent `A₁`/`A₂`, `l2Address ≥ r`), day window, `nonce ≥ MAX_NONCE`, record mismatch, SIPA mismatch, exact-length and padding fuzzing of the response | forge unit tests |
| Differential, end to end | resolver, registry and recovery agree on every intermediate: `msg`, `P`, `ctx`, `T₁`, `T₂`, `c`, `z`, `gtBytes`, both scalars, commitment, recovery address, SIPA | jest generates, forge asserts, `OXIDE_GENERATE_TEST_DATA=1` |
| e2e | register user and resolver → CCIP resolve through the gateway → deposit → watcher flips → broadcast → wallet derives from the note → relayer deploys and sweeps → `store_deposit`; a recovery scan finds an unbroadcast SIPA | anvil + Aztec sandbox |
| Gas | forge snapshot of `resolveWithProof`; `eth_call` against geth defaults and the providers wallets use | forge, live RPC probes |
| Performance | gateway p50/p99 latency and memory without the prover | load test on dev |
| Security review | secret-dependent branches and memory access in the resolver; no secrets in logs, traces or metrics | manual review, `dudect`-style timing test if a native library is adopted |
| Rollout rehearsal | fresh registry and pool on dev, re-registration, relayer with both registries, ENS flip and rollback | dev deployment |

## 13 Documentation plan

- Rewrite [sipa.md](./sipa.md) after the cutover (PR 8): keys, derivation, callback, broadcast, recovery, `MAX_NONCE` sizing with v2 numbers.
- Update the resolver README and deploy runbook: new secrets, their generation and rotation consequences, Lambda sizing, store migration.
- Update the resolver scorecard interfaces.
- Write a wallet integration note: note layout, `b` derivation guidance, the recovery algorithm, the vectors to pass.
- Keep the fixture `notes` fields as the byte-level source of truth until PR 8 lands.

## 14 Open questions

1. DLEQ or pairing check ([alternative D](#9-alternatives-considered))? The choice gates PR 4 and PR 5.
2. Global per-name issuance cap. A Redis token bucket per name (for example burst 20, 1 per second sustained) issues at most 86,400 nonces per day. Exhaustion becomes arithmetically impossible, and a smaller `MAX_NONCE` becomes safe. Parameters and ownership are open.
3. Note contents: the minimal `(day, nonce, resweepable)` note forces one pairing per note in the wallet. A fatter note with `commitmentScalar` and `recoveryTweak` spares it but grows the note to seven fields. The wallet team decides.
4. Resolver arithmetic runtime. `@noble/curves` takes about 30 ms and is not constant-time. A native pairing (bb, gnark or mcl through a binding) takes about 1–2 ms with constant-time scalar multiplication. Both the latency headline and the side-channel posture depend on this choice.
5. Skip the in-library G₂ subgroup check for stored `B₂` (`pairingUnchecked`, −1.64 M gas)? Safe if and only if signup validates.
6. `eth_call` caps of the providers the target wallets use. Measure before the cutover; a cap below ~12 M blocks resolution for those users.
7. `MAX_NONCE` after question 2: a smaller bound shortens the worst-case scan.
8. Wallet derivation of `b`. Recommendation: derive it from the account master secret with a dedicated domain separator, so the seed alone recovers everything.
9. Re-registration timeline and the ENS flip moment, given that un-migrated names stop resolving.
10. Ownership and schedule of the wallet and recovery-kit work outside this repository.

## Appendix A: DLEQ conformance vector

This vector isolates the proof and transcript layer: `P = [17]g₁` is supplied directly, so it is not a hash-to-curve vector. `B₂ = g₂`. Decimal integers are mathematical values; hex strings have no `0x` prefix.

```
a            = 42
chainId      = 1
registry     = 1111111111111111111111111111111111111111
node         = 3333333333333333333333333333333333333333333333333333333333333333
day          = 20000
nonce        = 424242
expectedSIPA = 2222222222222222222222222222222222222222

B₂.x_im = 11559732032986387107991004021392285783925812861821192530917403151452391805634
B₂.x_re = 10857046999023057135944570762232829481370756359578518086990519993285655852781
B₂.y_im = 4082367875863433681332203403145435568316851327593401208105741076214120093531
B₂.y_re = 8495653923123431417604973247489272438418190587263600148770280649306958101930

A₁.x = 4312786488925573964619847916436127219510912864504589785209181363209026354996
A₁.y = 16161347681839669251864665467703281411292235435048747094987907712909939880451
P.x  = 12852522211178622728088728121177131998585782282560100422041774753646305409836
P.y  = 15918672909255108529698304535345707578139606904951176064731093256171019744261
V.x  = 8789530020798369726097878531765454566144275451021150601593941656700225075605
V.y  = 15229925274868344308118299939768253264169436094477243810968543320324157201350

h1   = 202e038d9671edf196c7fc4013294aae3271377c01a285401bbd3b2ab005e9fa
t    = 3882788106853848396789613051544540479873081592717278377791682256190745719153
T₁.x = 3625707359560139532126009983975043814804022489357707529800050192216143978904
T₁.y = 2608944157230591769402656111272900570526445279786272534219762418097675862248
T₂.x = 857766038900136468810639980723500912604348347462431611656199830946887600277
T₂.y = 10842264538424315642112845057048931636485380149035755136002574390945252060408
expand_message_xmd_output = 84189fa8b702288f826d7d8a31626301ad871182540664f6e127460fa0e806f14d5e59c4f69a26734cde27efb35557de
c    = 17674091507340912667288374313773412402107232211670676577814300807080951164044
z    = 1994373772636822866523538891280508357732444868740526960253373810013205758023
```

The 432-byte `ctx`:

```
0000000000000000000000000000000000000000000000000000000000000001111111111111111111111111111111111111111133333333333333333333333333333333333333333333333333333333333333330988f35db6971fd77c8f9afdae27f7fb355577586de4c517537d17882f9b3f3423baffa63fafc8c67007390a6e6dd52860b4a8ae95f49905d52cdb2c3b4cb203198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c21800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa1c6a451060210f3baad93fe1631753751da9857edae0468e8e4bee7dd33cfb2c2331a64aa86c50d2d1e0237893ef7744a77228881ce73fcc2ad555a37d4ab405136eb29c25e16557ca4c446010f375411c35068601722f650348531e1f8c399521abd50d0a5f2d76e2df150bb6ad006467528268494d1d82c4ed57ffbc03dbc600004e20000679322222222222222222222222222222222222222222
```

The 224-byte ABI response:

```
136eb29c25e16557ca4c446010f375411c35068601722f650348531e1f8c399521abd50d0a5f2d76e2df150bb6ad006467528268494d1d82c4ed57ffbc03dbc627132e6944b6ab736af929d344c325cb25c7536fbe8af5f791000562609c2c8c0468c68aa470832baedf0a627a5eeef3bb586c59f723e60c525375f1ae7100470000000000000000000000000000000000000000000000000000000000004e2000000000000000000000000000000000000000000000000000000000000679320000000000000000000000002222222222222222222222222222222222222222
```

Every implementation must accept this vector. It must reject each of these independent mutations:

- one flipped bit in `V`, `c`, `z`, `node`, `day`, `nonce`, `registry`, `B₂` or `expectedSIPA`;
- `c = r` or `z = r`;
- an invalid or infinity `V`;
- a swapped G₂ real/imaginary coefficient;
- non-zero ABI padding;
- a truncated response;
- one appended byte.

## Appendix B: Glossary

| Term | Meaning |
| --- | --- |
| SIPA | Segregated Incoming Payment Address: the counterfactual L1 deposit address a sender pays into |
| Resolution index | the pair `(day, nonce)` that identifies one resolution of one name |
| Shared secret `S` | the G_T element `e(P, g₂)^(ab)` that the resolver, the registry and the recipient each compute |
| `commitmentScalar` | the BN254 scalar hashed from `S`; the v2 equivalent of `sharedSecretSalt` for the recipient commitment |
| `recoveryTweak` | the secp256k1 scalar hashed from `S`; the v2 equivalent of the salt for the recovery address |
| DLEQ | discrete-logarithm-equality proof; here the Chaum–Pedersen proof that `V` and `A₁` share the scalar `a` |
| FF1 | the NIST format-preserving encryption mode used to permute counters into nonces |
| Callback | `AccountRegistry.resolveWithProof`, the EIP-3668 verification step run in the sender's `eth_call` |
| Gateway | the resolver's HTTP service that answers CCIP-read requests |
| Watcher | the resolver's process that detects funded SIPAs and broadcasts them on L2 |

## Appendix C: References

- D. Chaum, T. P. Pedersen, "Wallet Databases with Observers", CRYPTO 1992 — the DLEQ proof.
- D. Boneh, B. Lynn, H. Shacham, "Short Signatures from the Weil Pairing", ASIACRYPT 2001 — the structure `V = [a]H(msg)` and its pairing verification (alternative D).
- [RFC 9380](https://www.rfc-editor.org/rfc/rfc9380.html), Hashing to Elliptic Curves — `hash_to_curve`, `hash_to_field`, `expand_message_xmd`, Shallue–van de Woestijne, DST rules.
- [RFC 6979](https://www.rfc-editor.org/rfc/rfc6979.html), Deterministic Usage of DSA and ECDSA — the DLEQ prover nonce.
- [RFC 5869](https://www.rfc-editor.org/rfc/rfc5869.html), HKDF — per-day FF1 keys.
- [NIST SP 800-38G Rev. 1, second public draft](https://csrc.nist.gov/news/2025/comment-on-the-2nd-draft-of-sp-800-38g-rev-1) — FF1 and the one-million minimum domain.
- [EIP-196](https://eips.ethereum.org/EIPS/eip-196), [EIP-197](https://eips.ethereum.org/EIPS/eip-197), [EIP-1108](https://eips.ethereum.org/EIPS/eip-1108) — BN254 precompiles, encodings and gas.
- [EIP-3668](https://eips.ethereum.org/EIPS/eip-3668), CCIP Read — the resolution flow.
- [EIP-170](https://eips.ethereum.org/EIPS/eip-170) — the contract size limit behind the library topology.
- [RFC 3552](https://www.rfc-editor.org/rfc/rfc3552.html), Guidelines for Writing RFC Text on Security Considerations — the structure of [section 7](#7-security-considerations).
- gnark-crypto v0.21.0 `ecc/bn254/hash_to_g1.go`; noble-curves 1.9.7 `bn254`; barretenberg `crypto/poseidon2` — the pinned reference implementations.
- [sipa.md](./sipa.md) — SIPA v1.
