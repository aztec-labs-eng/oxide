# Oxide TEE / Enclave Boundary Security Audit — Malicious-Host Threat Model

**Scope:** The AWS Nitro enclave signer (`yarn-project/tee-enclave`), its shared library (`yarn-project/oxide-lib`), the client that talks to it (`yarn-project/oxide-client`), the L1 registration path (`l1-contracts/src/core/OxidePortal.sol`, `l1-contracts/src/core/lib/TEERegistrationLib.sol`), and the deployment/fleet plumbing (`enclave/`, `infra/`, `deploy/`).

**Threat model audited:** The enclave image is trusted and its PCR0 is correctly attested/allow-listed. Everything outside the enclave — the parent EC2 instance, the vsock bridge, the HTTP proxy/router, networking, lifecycle, scheduling — is fully attacker-controlled. The attacker can run arbitrary software on the parent, invoke every enclave entry point arbitrarily/concurrently/repeatedly/out of order, restart the enclave, and (because the image is public) launch and validly attest arbitrarily many identical clones. No hardware or microarchitectural side channel is assumed. The question: can such an attacker break the enclave's confidentiality, integrity, authentication, or attestation guarantees — the way the 2026 Signal SGX contact-discovery attacker did by driving enclave lifecycle/concurrency to trigger a software bug and extract an attested session key?

**Bottom line up front:** I found **no confirmed path** by which a party controlling only the host can extract enclave key material, corrupt enclave memory, decrypt another client's sealed traffic, or forge a TEE signature over an invalid operation. The architecture is unusually resistant to the Signal-style attack for three structural reasons: (1) there is **no long-lived or provisioned secret** to steal — every enclave mints ephemeral keys at boot and there is **no KMS/attestation-gated key release**; (2) the client anchors trust in the **on-chain registration binding**, not in the host-delivered attestation blob, so a lying host cannot substitute keys; (3) the sensitive code runs in a **memory-safe runtime** with private keys held in the JS heap, isolated from the only native/WASM components. The residual issues are attestation-*policy* weaknesses (PCR0-only, permissionless registration, no revocation) and one latent AEAD-nonce footgun. Details and rankings below.

---

## 1. Architecture / trust-boundary map

### Inside the TEE (trusted, measured into PCR0)
- **Node app** `tee-enclave/dest/main.js` (`src/main.ts` → `src/start.ts`). At boot it:
  - reads portal context from env vars **baked into the EIF via Dockerfile `ARG`→`ENV`** (`enclave/Dockerfile:191-198`), so `PORTAL_ADDRESS`, `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS`, `ROLLUP_VERSION` are part of the measurement, not host-supplied at runtime;
  - generates a fresh secp256k1 signing key and a fresh P-256 HPKE key (`src/worker_data.ts:30-42`, `Buffer32.random()` + `generateEncryptionKeypair()`);
  - fetches one boot attestation over `/dev/nsm` committing to those public keys (`src/nsm_attestation_provider.ts`);
  - spawns one worker thread per logical CPU, each holding a copy of the same key material and a **shared** signature-budget counter (`src/worker_pool.ts`, `src/worker_data.ts`);
  - listens for length-prefixed RPC frames on TCP loopback `127.0.0.1:5001` (`src/rpc.ts:107-146`).
- **`nsm-attest` / `nsm-describe-pcrs`** static musl binaries (`enclave/nsm-attest`), the only bridge to the NSM.
- **`start.sh`** brings up loopback, asserts hwrng is `nsm-hwrng`, clocksource is `kvm-clock`, PCRs 0–2 are locked, then runs an in-enclave `socat VSOCK-LISTEN:5000 → TCP:127.0.0.1:5001` and execs Node (`enclave/start.sh`).

### Outside the TEE (untrusted — attacker-controlled in this model)
- The **parent EC2 instance**, its `nitro-cli run-enclave` invocation (`enclave/systemd/oxide-tee-enclave.service`), the host-side **vsock↔TCP bridge**, the **tee-proxy** (HTTP :8080, `yarn-project/tee-proxy`), the **tee-router**/Fargate fleet router, Cloud Map discovery, and all networking.
- The **registrar Lambda** (`yarn-project/tee-registrar`, IAM in `infra/modules/tee-fleet/main.tf`) which submits enclave attestations to L1. It holds only a **gas-only** L1 key (`infra/modules/tee-fleet/main.tf:381-399`).

### Trust anchors (not host-controlled)
- **AWS Nitro root cert** and the enclave measurement chain (trust_model.md:10-11).
- **L1 `OxidePortal`** storage: `$approvedTeePcr0` (owner-gated allow-list) and `$teeBindings` (the keys proven at registration). This is the source of truth the client checks against.

### Data flow (host → enclave → crypto → response)
Client → HTTP POST to proxy → host vsock bridge → in-enclave socat → Node RPC (`rpc.ts`) → worker (`worker_entry.ts`) → `EnclaveSession.handle` → `LocalTeeSigner.*` (`signer.ts`) → validation (`membership.ts`, `da_extractors.ts`, `verify_and_decode_tx_effects.ts`, `refund_auth.ts`) → `Secp256k1Signer.sign` (`libsecp256k1_signer.ts`) → HPKE-sealed response (`encryption.ts`) → back out through the untrusted transport.

---

## 2. Host capability inventory

A party controlling the parent can:
1. Deliver **arbitrary bytes** for every RPC frame (outer envelope, and any HPKE ciphertext it can construct or replay).
2. **Send any RPC method itself.** The enclave's encryption pubkey is public, so the host can seal its own `sign*` requests and read the responses (it is the HPKE sender). This makes the host a first-class client.
3. **Reorder, duplicate, drop, delay, and replay** frames and whole requests; open many concurrent vsock connections (`socat ...,fork`).
4. **Kill / restart** the enclave at will (`nitro-cli terminate-enclave`), resetting all in-memory state.
5. Choose enclave **CPU/memory** (`/etc/default/oxide-tee-enclave`), hence worker count.
6. **Answer `getAttestation` with anything**, and route a client's sealed call to any host it likes (or nowhere).
7. **Launch unlimited identical clones** and obtain valid Nitro attestations for each, and **register them on L1 permissionlessly** (`OxidePortal.registerTee`).
8. Deny service arbitrarily (accepted by the trust model: "Enclave hosts and network proxies are untrusted"; "TEE proxies can deny service but cannot forge signatures").

A party controlling the parent **cannot**:
- Read or write enclave RAM (no assumed side channel; Nitro isolates it).
- Change the measured portal context or any baked-in constant without changing PCR0.
- Produce a fresh valid HPKE ciphertext under *another* client's ephemeral key (it lacks that ephemeral secret) — it can only replay captured bytes.

---

## 3. Attack-surface inventory (every enclave entry point + host-controlled input)

| Entry point | Host controls | Notes |
|---|---|---|
| TCP framing (`rpc.ts` + `framing.ts`) | Raw frame bytes, length prefix (≤160 MB), chunking, connection count | `FrameReader` bounds length; one request per connection |
| Outer envelope (`codec.ts decodeRequest`) | JSON, method string, base64 payload | Zod union; only `getAttestation` allowed in plaintext |
| `getAttestation` | (no params) | Returns the public attestation blob |
| HPKE open (`encryption.ts openRequest`) | 65-byte `enc` + AEAD ciphertext | Invalid points/ciphertext → `OpenError`, generic |
| Inner request (`rpc.ts dispatchInner`) | Inner JSON-RPC method+params | Nested encryption rejected |
| `signTokenOperation` (`signer.ts:547`) | `TokenOperation` (spends/deposits/withdrawals/notes, tree witnesses, blob field streams, block headers, signatures, address preimages) | Heaviest surface |
| `signWithdrawalFinalization` (`signer.ts:598`) | `WithdrawalFinalizationInput` | Archive membership + blob decode |
| `signFrozenNotesRefundFinalization` (`signer.ts:661`) | `FrozenNotesRefundFinalizationInput` | Auth sigs + unspent-at-tip |
| `signFrozenDepositRefundFinalization` (`signer.ts:727`) | `FrozenDepositRefundFinalizationInput` | Deposit-message membership |
| `signUnprocessedDepositRefundFinalization` (`signer.ts:794`) | `UnprocessedDepositRefundFinalizationInput` | "unprocessed" leaf-index check |
| L1 `registerTee` (`OxidePortal.sol:219`) | Full attestation TBS + signature + claimed keys | **Permissionless** |

All `sign*` params are re-parsed with per-method Zod schemas (`codec.ts:161-163`, `types.ts`) that **bound every array** (`boundedArray`, `types.ts:59-70`) and every buffer length (`boundedBytes`/`fixedSizeBufferSchema`, `types.ts:84-120`) before instantiation — the deliberate defense against ZodError message-amplification and oversized inputs.

---

## 4. Findings (ranked)

### F-1 — Medium/High (largely by-design; latent-critical): PCR0-only, permissionless registration with no revocation
**Files:** `l1-contracts/src/core/OxidePortal.sol:219-234` (`registerTee`, no access modifier), `.../TEERegistrationLib.sol:193-252` (validates PCR0 + user_data + attestation only), `OxidePortal.sol:149-150` (`approveTeePcr0` is the *only* PCR0 mutator, append-only), `OxidePortal.sol:746-758` (`isTeeActive`/`_assertTeeActive` = "registered" i.e. `pcr0Hash != 0`).

**What attestation actually authorizes:** any enclave whose attestation proves an allow-listed PCR0 (and passes the on-curve + user_data checks) can register **its own** keys and thereby become a permanently-active TEE signer. There is **no binding to operator/deployment identity** beyond the measurement, and **no `revokeTee` / `unapprovePcr0` / deregistration** anywhere. The append-only note is explicit in `TEERegistrationLib.sol:121-131`. The only escape hatch is the owner's terminal `freeze()`.

**Consequence:** the attacker's clone (`Host capability #7`) is a valid, forever-active signer. This is the exact "authorization based solely on PCR0/image measurement" pattern the threat model calls out.

**Why it is not directly exploitable today (be precise):** a clone runs the *honest* enclave code, so it will only sign operations that pass the full in-enclave validation (balance invariant `signer.ts:502-507`, note/withdrawal authenticity, membership proofs, auth signatures). It therefore cannot forge value; and per the trust model fund theft "needs both private Aztec and TEE failure." So a clone gains the *capability* of an approved signer but not the *ability* to misuse it — as long as the honest-code and no-secret assumptions hold.

**Why it is nonetheless the top-ranked item:** it is a single-assumption defense. It becomes **critical** the moment any of these changes: (a) a secret is ever provisioned to the enclave conditioned on PCR0 (a KMS `Decrypt` with a `RecipientAttestation`/PCR0 condition, an S3/Secrets read, a shared long-term key) — a clone would then obtain production secrets outright; (b) a since-fixed bug in a previously-approved image is discovered — the old PCR0 and every enclave registered under it stay valid forever with no way to revoke; (c) an enclave's ephemeral key leaks — the binding cannot be pulled. Recommend documenting the invariant "**never provision any secret to the enclave keyed on PCR0 alone**" as load-bearing, and adding revocation (see §10).

### F-2 — Medium (latent crypto): fixed all-zero AEAD nonce is unsafe under host replay
**File:** `yarn-project/oxide-lib/src/encryption.ts:139-153` (`RESPONSE_NONCE = new Uint8Array(12)`; `sealResponseWithKey`/`openResponseWithKey`).

The response key is derived deterministically as `export(RESPONSE_EXPORT_LABEL, 16)` from the HPKE recipient context, which is a pure function of `(enclave private key, request enc)` (`encryption.ts:127-136`). The response is then a single AES-128-GCM message under **nonce 0**. The safety comment ("one round-trip per HPKE context … fixed-zero nonce … is safe") holds for one honest round trip but **not against a replaying host**: the host can resend a captured `[enc‖ciphertext]` (`Host capability #3`), and the enclave will re-derive the *same* key and re-encrypt its response under the *same* (key, nonce). If two replays ever yield **different** response plaintexts, their ciphertexts XOR to the plaintext XOR (GCM keystream reuse) and the GHASH key is exposed for tag forgery — a classic catastrophic GCM nonce reuse, exploitable without knowing the key.

**Why it is not a confirmed disclosure today:** enclave responses are deterministic — `libsecp256k1` uses RFC-6979 deterministic ECDSA (`libsecp256k1_signer.ts:63-68`), validation is input-only, and error strings are deterministic — so identical replays produce byte-identical ciphertexts (XOR = 0, no leak). The only response-affecting global mutable state is the signature-budget counter, and crossing it triggers `process.exit` (`worker_entry.ts:14-17`), tearing the enclave down rather than serving a second, divergent response. So the divergence needed to weaponize the reuse is not reliably reachable, and the responses that *could* leak contain signatures/nullifiers/public inputs that become public on-chain anyway.

**Why it is still worth fixing:** the safety argument is fragile and rests on properties (determinism, non-secret responses) that a future change could silently break; the fix is trivial and removes the footgun entirely (see §10). Ranked Medium as a latent/defense-in-depth crypto weakness, not a confirmed break.

### F-3 — Low/Medium (defense-in-depth): no PCR0 revocation / TEE deregistration
Covered structurally under F-1 but called out separately because it is the recovery-side gap: once an image is approved or an enclave registered, the only remediation for a discovered image bug or a leaked ephemeral key is the portal-wide terminal `freeze()` (`OxidePortal.sol` `freeze`, trust_model.md:15-16,30-33). There is no scalpel. See §10 for a proposed `revokeTee(address)` + PCR0 disable.

### F-4 — Low (defense-in-depth): boot attestation carries no client nonce
**Files:** `tee-enclave/src/nsm_attestation_provider.ts:14-33` (only `user_data` is sent to `nsm-attest`, never a `nonce`); `oxide-lib/src/attestation/nitro_attestation/verify_nitro_attestation.ts:23-24,42-44` (an `expectedNonce` path exists but is unused by any caller).

The enclave produces a single static boot attestation with no freshness challenge. It is not a confidentiality/integrity break here — the client never trusts the attestation blob for keys (see F-8), and sealed-channel liveness is proven by the HPKE round trip — but it forecloses using attestation as an anti-replay/liveness proof and means a captured attestation is replayable until `TEE_ATTESTATION_MAX_AGE` lapses. Recommend supporting a caller nonce for flows that want proof-of-liveness.

### F-5 — Low (hardening): signature-budget counter increments on rejected attempts
**File:** `tee-enclave/src/signature_budget.ts:30-39` (`consume` does `Atomics.add(used, 0, 1)` unconditionally, then throws if over limit).

Every rejected signature still advances the `Int32Array` counter, which could in principle overflow to negative (~2^31 attempts past the limit) and transiently re-open the budget. It is **not reachable** in practice: the first over-limit `consume` fires `onExhausted → process.exit(1)` (`worker_entry.ts:14-17`; and any worker exit brings the whole process down via `worker_pool.ts:108-119`), so the counter cannot climb billions past the cap before the enclave dies. Harden anyway with a pre-check (`Atomics.load` then conditional add) or a saturating/`BigInt64` counter so correctness does not depend on the exit racing the counter.

---

## 5. Concrete exploit scenarios for the serious findings

**F-1 — register a clone as a production-equivalent signer**
1. Pull the public EIF; launch it on an attacker EC2 host (no `--debug-mode`, so PCR0 is genuine and matches the allow-list; the debug-mode all-zero PCR0 is explicitly refused, `TEERegistrationLib.sol:54-57,128`).
2. Fetch its boot attestation (plaintext `getAttestation`); it commits to the clone's freshly generated keys.
3. Call `OxidePortal.verifyTeeCACert`/`verifyTeeClientCert`/`verifyTeeAttestationHash`/`verifyTeeAttestationSig`, then `registerTee(tbs, sig, cloneKeys…)` — no owner check (`OxidePortal.sol:219`). The clone is now `isTeeActive == true` forever.
4. **Today:** the clone can only produce signatures over operations that pass honest validation, so no theft follows. **The exploit that this *enables*:** if a future build ever gates a secret on PCR0 (KMS decrypt with attestation condition, a shared key, an S3 secret), step 3's clone — which the attacker's host fully controls at the process boundary — is the vehicle to request/receive that secret exactly as production would. The finding is the standing capability, not a present theft.

**F-2 — force AEAD keystream reuse (illustrative, currently blocked)**
1. As the victim's malicious host, capture a client's sealed request `R = [enc‖ct]`.
2. Replay `R` while budget is available → observe `C_success = GCM(k,0,P_success)`.
3. Drive global state so the *same* `R` now diverges (e.g. across the budget-exhaustion boundary) → observe `C_error = GCM(k,0,P_error)` under the same `k,0`.
4. `C_success ⊕ C_error = P_success ⊕ P_error`; with `P_error` known ("signature budget exhausted"), recover `P_success`, and recover the GHASH subkey to forge tags for nonce 0.
   Step 3 is where the attack dies today: crossing the budget triggers `process.exit`, so the second divergent response is not served, and non-budget divergence does not exist because responses are deterministic. The scenario is included to show the exact precondition a refactor must never introduce.

---

## 6. Classification of everything examined

**Confirmed exploitable vulnerabilities:** none found (no host-only path to key extraction, memory corruption, cross-client decryption, or forged-signature-over-invalid-operation).

**Likely vulnerabilities requiring validation:** none rise to "likely." F-2's weaponization requires a response-divergence primitive I could not construct against the current code; confirming it truly cannot exist would require proving no `sign*` path is nondeterministic under concurrency (I verified the security checks are sequential `for…of` loops and signing is RFC-6979 deterministic, but a formal argument over the bb.js WASM singletons under interleaving was not attempted — see §10 test proposal).

**Defense-in-depth weaknesses:** F-1 (PCR0-only permissionless auth), F-3 (no revocation), F-4 (no attestation nonce), F-5 (budget counter overflow), F-2 (latent nonce reuse).

**Looks dangerous but is actually protected:**
- **Client never verifies the fetched attestation document.** `FleetSigner.verifyAndPin` (`oxide-client/src/fleet_signer.ts:177-202`) takes the host-supplied `getAttestation` blob only as a *lookup key*: it derives the eth address from the userData pubkey, reads the **on-chain** `$teeBindings` entry, checks the PCR0 is approved, and requires all four keys to equal the binding. Since the binding's keys were proven against a full Nitro attestation at `registerTee` time (`TEERegistrationLib.sol:209-225`), sealing to that encryption key is safe **even though the blob itself is unauthenticated**. A lying host can at most steer the client to a *different already-registered honest* enclave, which is functionally equivalent. Not a vulnerability.
- **Host injecting a different portal context.** Impossible: portal context is baked into PCR0 (`Dockerfile:191-198`), the signer only ever uses `this.portalContext` (`signer.ts:299,346,599,733,800`), and `PortalContextSchema` is not part of any RPC param schema (`codec.ts`).
- **Enclave reset/rollback by restart.** No persistent state exists; restart mints a brand-new key that must be re-registered (a new identity), so there is nothing to roll back. The "kill to reset the counter" move yields a fresh key with a fresh (legitimate) budget, not a reused key with a reset budget.
- **Host calling `sign*` directly / concurrently / out of order.** Allowed by design; the enclave validates every operation, holds no cross-request mutable state except the atomic budget, and the host learns only responses to requests it itself authored. `LocalTeeSigner` fields are immutable; async interleaving within a worker cannot corrupt another request's locals.
- **Memory-corruption → key extraction (the Signal primitive).** Signing/encryption keys live in the JS heap (`Buffer32`, `CryptoKey`). The only native/WASM code is `libsecp256k1` (fixed-size validated buffers), `@hpke/core` (WebCrypto), and bb.js WASM (sandboxed linear memory that cannot reach the JS-heap keys). No `unsafe`/FFI in the enclave TS. A WASM OOB would corrupt WASM memory, not disclose the secp/P-256 keys.
- **KMS confused deputy.** The enclave has **no outbound network and no KMS access** (`Dockerfile:11`, `start.sh:2`). KMS `Decrypt` appears only in the **registrar/host** IAM for config decryption (`infra/modules/tee-fleet/main.tf:408-412`), scoped to a gas-only registrar key with the deployer/relayer keys explicitly excluded (`:381-399`). No secret is released to the enclave on an attestation/PCR0 condition.
- **Array/length/index amplification & OOB in deserialization.** `boundedArray`/`boundedBytes`/`fixedSizeBufferSchema` cap sizes pre-parse (`types.ts:59-120`); membership sibling paths must declare the exact tree height (`types.ts:114-120`); `computeRootFromSiblingPath` range-checks the leaf index (`membership.ts:29-31`); `txIndexInBlock` is bounds-checked (`verify_and_decode_tx_effects.ts:88-90`); error messages are capped at 4096 chars and rendered defensively (`codec.ts:113-126`, `rpc.ts:224-235`).
- **Error/secret leakage in cleartext.** Inner (`sign*`) errors are sealed inside HPKE (`rpc.ts:195-207`); only outer-envelope errors (bad JSON, unknown method, HPKE open failure) go in cleartext and are generic. Private detail in errors is limited to the sealed channel and to the requester's own request.

---

## 7. Attestation analysis — what the policy proves vs. what callers assume

- **What a valid attestation proves:** an AWS Nitro enclave with an allow-listed PCR0 measurement generated the committed secp256k1 and P-256 keys, recently (within `TEE_ATTESTATION_MAX_AGE`, checked on-chain, `TEERegistrationLib.sol:289`). Chain verification: COSE ES384 leaf signature + cabundle walk to a trusted root (`verify_nitro_attestation.ts:58-129`); user_data is the exact 140-byte `domain‖pubKeyX‖pubKeyY‖encPubKeyX‖encPubKeyY` SHA-256 (`user_data.ts:28-45`, mirrored on-chain `TEERegistrationLib.sol:305-327`).
- **What it does NOT prove:** *which* physical deployment produced it, or that it is the operator's blessed instance. PCR0 does bind the deployment *context* (portal/chain/token/version are compiled in), but **not deployment identity**. Therefore **a malicious third party can run an indistinguishable, correctly attested clone** and register it (F-1). Any caller that reads "approved PCR0 signer" as "*the* production enclave" is assuming more than attestation proves. In this codebase the clients do *not* make that mistake for confidentiality (they anchor on the on-chain binding), and the protocol tolerates multiple equal signers — so the gap is a policy/authorization concern, not a live confidentiality break.
- **Freshness:** no client nonce (F-4); freshness for registration comes from the signed timestamp + max-age, and for the live channel from the HPKE handshake.

---

## 8. Secret-provisioning analysis

- **How secrets enter the enclave:** they don't. The signing key and HPKE key are generated **inside** the enclave at boot from the NSM hwrng (`start.sh:16-22` asserts `nsm-hwrng`; `worker_data.ts:30-42`). Nothing is fetched from KMS, Secrets Manager, SSM, S3, or the parent. The `PORTAL_CONSTANT_SECRET` referenced in comments is literally `0` (`oxide-lib/src/oxide_constants.gen.ts:21`) — the public Aztec L1→L2 message secret, not a confidential value.
- **Could a clone or malicious parent obtain them?** No. Each enclave's private keys never leave its address space (the P-256 key is a non-extractable `CryptoKey`; the secp key is a heap `Buffer32` only ever used to sign/derive its own pubkey — `signer.ts`, `libsecp256k1_signer.ts`; never serialized into any response). A clone generates unrelated keys. Because there is no shared or PCR0-released secret, the canonical "clone decrypts the same KMS-wrapped blob" attack has no target here.
- **The one rule this rests on:** never introduce a PCR0-conditioned secret release. If the enclave ever needs shared state (e.g. a long-term identity across reboots), gating it on PCR0 alone would immediately make F-1 a critical secret-exfiltration vector; it must additionally be bound to per-instance/operator identity.

---

## 9. Signal-style attack assessment (explicit answer)

**Could an attacker controlling only the untrusted host/parent compromise this enclave despite the expected measurement being correctly attested?**

**Not by any path I could confirm.** The Signal SGX attack chained a malicious host's lifecycle/concurrency control with a memory-safety bug to read enclave RAM and lift an attested session private key. The equivalent host capabilities exist here (arbitrary/concurrent/replayed/out-of-order RPCs, restart, clone-and-attest), but the composable software bug does not:
- The attack's prize — a provisioned/long-lived secret — **does not exist** (ephemeral per-boot keys, no KMS release).
- The memory-corruption primitive is **foreclosed** by a memory-safe runtime with keys off-limits to the only native/WASM code.
- Key **substitution** is defeated by anchoring client trust in the on-chain binding rather than the host-delivered attestation.
- **Reset/rollback** yields a new identity, not a reused-key rollback.

The genuine residual exposure is not memory disclosure but **attestation policy**: PCR0-only, permissionless, non-revocable registration (F-1/F-3). A correctly-attested clone is a first-class signer, and that is safe *only* while the honest-code and no-shared-secret invariants hold. The latent AEAD nonce reuse (F-2) is the one place where a future refactor could turn a host replay into a real disclosure, so it should be closed pre-emptively.

---

## 10. Recommended fixes and regression tests

**F-1 / F-3 (registration & revocation)**
- Add `revokeTee(address tee)` and a way to disable a PCR0 (`$approvedTeePcr0[h] = false`) as owner-gated actions; make `_assertTeeActive` also require the binding's `pcr0Hash` to be *currently* approved, so disabling a PCR0 retroactively deactivates every enclave under it. Emit events for indexers.
- Consider binding registration to operator identity for deployments that ever hold shared state: e.g. require the registration tx (or an inner signature) from an owner-approved registrar key in addition to the PCR0 proof, or bind an operator id into `user_data`.
- Document in `trust_model.md` and `AGENTS.md` the load-bearing invariant: *the enclave must never receive any secret released on a PCR0-only condition.*
- **Tests:** (a) a clone with an approved PCR0 but a fresh key registers successfully today → assert it becomes revocable and that post-revocation `withdraw`/`refund*` with its signature revert `UnregisteredTEE`/inactive; (b) disabling a PCR0 deactivates all bindings under it; (c) `registerTee` from a non-owner still succeeds only when the added operator/identity gate (if adopted) is satisfied.

**F-2 (AEAD nonce)**
- Stop using a fixed nonce for the response. Simplest robust fix: generate a random 12-byte nonce per `sealResponse`, prepend it to the ciphertext, and read it in `openResponse`. Alternatively derive the nonce from a transcript/sequence unique per encryption. This makes replay-induced key reuse impossible regardless of response determinism.
- **Tests:** a "Byzantine parent" test that captures a sealed request, replays it N times, and asserts (i) each response ciphertext is distinct even for identical plaintext, and (ii) no two responses ever share (key, nonce). Add a property test that the same request under the same `enc` never produces two GCM messages under one nonce.

**F-4 (attestation nonce)**
- Thread an optional caller `nonce` through `NsmAttestationProvider.attest` and `getAttestation`, and have liveness probes/registration bind it; keep `verify_nitro_attestation`'s `expectedNonce` wired to it.

**F-5 (budget counter)**
- Pre-check before incrementing (`if (Atomics.load(used,0) >= limit) throw` then `Atomics.add`), or use a `BigInt64Array`/saturating add so budget enforcement never depends on the exit winning the race.

**General Byzantine-parent fuzzing (addresses the "propose tests/fuzzers" ask)**
- A harness that drives `processFrame` directly with: truncated/oversized/garbage frames; valid-then-trailing bytes; duplicate and interleaved concurrent requests across workers; replayed `[enc‖ct]` pairs; requests crafted to hit every `throw` in `signer.ts`/`membership.ts`/`da_extractors.ts`/`verify_and_decode_tx_effects.ts`; and randomized `txIndexInBlock`, leaf indices, sibling-path lengths, and array counts at and just past every bound. Assert: never crashes the process except on the intended budget-exhaustion exit; never returns a signature for an operation violating the balance invariant or membership/auth checks; never emits key material; every error is bounded and (for `sign*`) sealed.
- A determinism test asserting each `sign*` method is a pure function of its input (same input ⇒ byte-identical output) under concurrent load — this is the property F-2's safety currently leans on, so it should be enforced, not assumed.

---

*Method note:* findings were derived from the implementation and deployment configuration, not from comments/docs. Where I state something is "protected," it is because I traced the guarding check to code (cited above). Where I could not construct an exploit (F-2 weaponization), I state the exact missing precondition (a response-divergence primitive) rather than asserting safety.
