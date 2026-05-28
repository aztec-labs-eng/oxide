# Nitro Enclave Security Audit

Audit against the practices described in [Trail of Bits — Notes on AWS Nitro Enclaves Attack Surface](https://blog.trailofbits.com/2024/09/24/notes-on-aws-nitro-enclaves-attack-surface/) (September 2024).

---

## Findings

| #                                                                                 | Severity | Title                                                      | Location                                                                            |
| --------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [1](#1--no-socket-level-timeout-in-the-enclave-rpc-server)                        | **HIGH** | No socket-level timeout in the enclave RPC server          | `yarn-project/tee-enclave/src/rpc.ts:115`                                           |
| [2](#2--no-runtime-entropy-source-verification)                                   | **HIGH** | No runtime entropy source verification                     | `yarn-project/tee-enclave/src/start.ts`                                             |
| [3](#3--hyperthreading-exposes-enclave-to-intra-core-side-channels)               | **HIGH** | HyperThreading exposes enclave to intra-core side channels | `enclave/aws/stack.yaml:34`                                                         |
| [4](#4--boot-attestation-has-no-nonce--freshness-is-unverifiable)                 | MEDIUM   | Boot attestation has no nonce — freshness is unverifiable  | `enclave/nsm-attest.c:159`                                                          |
| [5](#5--no-attestation-document-max-age-enforcement)                              | MEDIUM   | No attestation document max-age enforcement                | `yarn-project/tee-attestation/src/nitro_attestation/verify_nitro_attestation.ts:46` |
| [6](#6--attach-console-exposes-enclave-stderr-including-stack-traces-to-operator) | MEDIUM   | `--attach-console` exposes enclave stderr to operator      | `enclave/systemd/oxide-tee-enclave.service:12`                                      |
| [7](#7--clock-source-not-verified-at-enclave-boot)                                | LOW      | Clock source not verified at enclave boot                  | `yarn-project/tee-enclave/src/start.ts`                                             |
| [8](#8--vsock-bridge-socat-binds-to-all-interfaces-not-loopback)                  | LOW      | VSOCK bridge socat binds to all interfaces, not loopback   | `enclave/systemd/oxide-tee-vsock-bridge.service:15`                                 |
| [9](#9--ssh-default-cidr-is-00000-in-the-cloudformation-template)                 | LOW      | SSH default CIDR is `0.0.0.0/0` in CloudFormation template | `enclave/aws/stack.yaml:18`                                                         |
| [10](#10--pcr-lock-state-not-verified-at-boot)                                    | LOW      | PCR lock state not verified at boot                        | `yarn-project/tee-enclave/src/attestation.ts`                                       |

---

## 1 — No socket-level timeout in the enclave RPC server

**Severity:** HIGH
**Blog item:** _Connection Timeouts: Enforce timeouts on all connections to prevent resource exhaustion_

The `net.createServer` callback in `rpc.ts` sets no `socket.setTimeout()`. A connection that opens but never sends a frame holds a socket open indefinitely. The proxy on port 8080 enforces a 60 s round-trip timeout, but the threat model treats the parent EC2 kernel as adversary-controlled. An operator can connect directly to TCP 5001 (the VSOCK bridge) without going through the proxy, opening arbitrarily many idle connections that exhaust the enclave's file descriptors or memory. The `fork` option on the internal socat (`start.sh:21`) creates a new OS process per connection, compounding the exhaustion.

**Affected code — `yarn-project/tee-enclave/src/rpc.ts`:**

```typescript
const server = net.createServer(socket => {
  const reader = new FrameReader();
  let handled = false;

  socket.on('data', (chunk: Buffer) => { ... });   // no timeout set on socket
  socket.on('error', err => { ... });
});
```

**Fix:** Add `socket.setTimeout(60_000)` immediately after the socket is created in the `net.createServer` callback, and call `socket.destroy()` in the `'timeout'` event handler.

## Response

**Discussion — threat model mismatch:** This finding misreads the trust model. The enclave operator is adversarial with respect to the _key material and data_ inside the enclave, not with respect to its _liveness_. The only paths to TCP 5001 are through the operator's host (proxy → vsock-bridge → enclave socat, or a host-resident process going straight to VSOCK). An operator who wants to exhaust the enclave can simply `systemctl stop` it, drop packets, or never start it. Recommend dropping the finding or downgrading to LOW as defense-in-depth.

---

## 2 — No runtime entropy source verification

**Severity:** HIGH
**Blog item:** _Hardware RNG Verification: Confirm "the current RNG is set to `nsm-hwrng`" at runtime_

The enclave startup calls `EnclaveSession.create()` — generating all three ephemeral keypairs (Grumpkin Schnorr, secp256k1, X25519) — without first asserting that `/sys/devices/virtual/misc/hw_random/rng_current` is `nsm-hwrng`. If the NSM hardware RNG is not the active source, key material is generated from a potentially weaker entropy pool with no indication of the problem.

**Affected code — `yarn-project/tee-enclave/src/start.ts`:**

```typescript
export async function startEnclave(attestationProvider: AttestationProvider): Promise<void> {
  const bridgeContext = bridgeContextFromEnv();
  // ← no entropy source check here
  const session = await EnclaveSession.create(bridgeContext, attestationProvider);
  ...
}
```

**Fix:** Read `/sys/devices/virtual/misc/hw_random/rng_current` early in `startEnclave()`, assert it equals `nsm-hwrng`, and call `process.exit(1)` if not. This check must happen before `EnclaveSession.create()`.

## Response

**Status: ADDRESSED.** Check added in `enclave/start.sh` before `exec node`. Implemented in shell rather than TS so it runs before the Node runtime initializes and is automatically scoped to the production EIF entry (dev/local does not invoke `start.sh`).

---

## 3 — HyperThreading exposes enclave to intra-core side channels

**Severity:** HIGH
**Blog item:** _Full Core Assignment: Use complete CPU cores (no thread sharing) for enclaves_ / _NUMA Node Isolation_

The CloudFormation default is `c5.xlarge` (4 vCPUs = 2 physical cores × 2 HT threads). The enclave allocator is configured for 2 vCPUs, leaving 2 vCPUs for the host. On a 2-physical-core instance, all four logical CPUs share both physical cores — the enclave and the host are guaranteed to be co-resident on the same physical cores. This enables:

- **Execution-unit port contention** against Grumpkin scalar multiplication, P-384 ECDSA, and X25519 DH (HPKE key agreement)
- **L1/L2 cache timing attacks** — the operator process can observe the enclave's L1/L2 cache working set in real time
- **RIDL / MDS variants** on affected CPU generations

A `c5.xlarge` cannot satisfy the "no HT sibling sharing" requirement for any vCPU assignment — there are not enough physical cores to isolate host from enclave. The instance also has only one NUMA node, making full NUMA-node isolation impossible at this instance size.

**Affected files:**

- `enclave/aws/stack.yaml` — `c5.xlarge` default with `AllowedValues` that includes no large-enough alternative
- `enclave/systemd/oxide-tee-enclave.service` — `--cpu-count 2 --memory 4096`

**Fix:** Upgrade to at least `c5.2xlarge` (8 vCPUs, 4 physical cores) and allocate 4 vCPUs to the enclave so host and enclave run on strictly separate physical cores. For full L3 isolation, use an instance large enough to dedicate an entire NUMA node to the enclave (e.g., `c5.4xlarge` or larger with NUMA topology awareness).

## Response

**Status:** Disputed mechanism, real issue uncovered
**Severity (revised):** INFORMATIONAL for the stated finding; separate L3 concern worth tracking

Nitro allocates whole physical cores with SMT-sibling pairing enforced by the upstream `nitro_enclaves` driver, and reserves CPU 0 + sibling for the parent. On `c5.xlarge` the enclave gets one full core, the parent the other — host↔enclave HT, L1/L2, port-contention, and MDS/RIDL don't apply. The finding's mechanism is wrong.

**Real residual:** parent↔enclave **L3** sharing is demonstrated (Rammouz & Quoc, _Breaking Isolation_, SysTEX'26 — Prime+Probe on in-enclave GnuPG). `c5.2xlarge`/`c5.4xlarge` don't fix it. Real fixes: `c5.18xlarge` (fills one Skylake-SP socket) or much cheaper `c6a.8xlarge` (fills 2 full Milan CCDs, each its own L3). Defenses: constant-time crypto inside the enclave, plus a boot-time CPUID self-check that refuses to start unless vCPU count fills an L3 group on the detected SKU.

**Action:** no change for the HT/L1/L2 claim; track L3 separately.

## 4 — Boot attestation has no nonce — freshness is unverifiable

**Severity:** MEDIUM
**Blog item:** _Nonce Length Enforcement: Establish and enforce minimum nonce length requirements_

The `getAttestation` RPC returns a single attestation document generated once at enclave boot with `nonce: null`. There is no mechanism for a client to request a fresh attestation bound to a caller-supplied nonce. Consequences:

1. A client registering a new TEE on-chain cannot prove the attestation was produced specifically for their registration request — within the leaf certificate's 3-hour validity window, an adversary who intercepted a prior `getAttestation` response could replay it for the same keys.
2. `TEERegistrationLib.registerTee()` performs no attestation freshness check beyond leaf certificate validity, giving the adversary the full 3-hour replay window.

The ephemerality of keys is a partial mitigation: a replayed attestation from a _different_ boot would carry different keys and fail registration. But within a single boot session — where keys are stable for the process lifetime — no per-interaction freshness guarantee exists.

**Affected code — `enclave/nsm-attest.c`:**

```c
off += cbor_enc_text(req + off, "nonce");
off += cbor_enc_null(req + off);   // nonce always null
```

**Fix:** Accept an optional nonce parameter in the `getAttestation` RPC, pass it to `nsm-attest` via stdin or a flag, include it in the CBOR attestation request, and validate it in the client-side `verifyTeeAttestation` call.

## Response

**Status:** Disputed — no replay attack against Oxide's binding model
**Severity (revised):** INFORMATIONAL

The attestation's `user_data` already binds to specific keys (`pubKeyX/Y`, `encPubKeyX/Y`), so a replayed document can only re-register the same TEE. Registration is permissionless by design (`DESIGN.md` "Registration of a new enclave on L1 is a multi-step process driven by anyone"), and `_recordBinding` rejects re-registration with `AlreadyRegistered` — replay produces either the identical binding the legitimate caller would have produced, or nothing. The attestation is consumed exactly once per boot, at registration; every post-registration signature is signed live by the enclave's registered key, so per-interaction freshness comes from the signature itself, not from the attestation.

A caller-supplied nonce protects against "prove the enclave is live for _this caller, right now_" — useful when an attestation gates a request whose meaning depends on the requester. Here it doesn't: the attestation only claims "this PCR0 generated these keys," which is true regardless of who relays the document. Cross-boot replay is foreclosed separately by per-boot key ephemerality.

**Action:** no change.

---

## 5 — No attestation document max-age enforcement

**Severity:** MEDIUM
**Blog item:** _Timestamp Validation: Check attestation timestamps in addition to nonces_

`verifyNitroAttestation` validates that certificates are valid at the attestation timestamp, but imposes no maximum age on the attestation document itself. The AWS Nitro leaf certificate has a 3-hour validity window, so any attestation is implicitly accepted up to 3 hours after it was generated. Neither the off-chain `verifyTeeAttestation` helper nor the on-chain `NitroValidator` enforce a shorter window.

**Affected code — `yarn-project/tee-attestation/src/nitro_attestation/verify_nitro_attestation.ts`:**

```typescript
// uses attestation timestamp only to check cert validity — no max-age on the document itself
const validationTime =
  input.now ??
  (parsed.timestamp != null ? new Date(Number(parsed.timestamp)) : new Date());
verifyCertificateChain(parsed, input.trustedRootCertificates, validationTime);
```

**Fix:** Add a configurable `maxAgeMs` field to `NitroAttestationVerificationInput` (e.g., 10 minutes), compute `now.getTime() - Number(parsed.timestamp)`, and throw if it exceeds the bound. Thread a strict value through the on-chain registration path.

## Response

**Status:** On-chain claim is misleading; off-chain claim is real but on an unused helper
**Severity (revised):** INFORMATIONAL

The on-chain registration path _does_ enforce a 1-hour document max-age: `TEERegistrationLib.validatePcr0` checks `ptrs.timestamp + maxAge*1000 >= block.timestamp*1000` with `TEE_ATTESTATION_MAX_AGE = 1 hours`. The finding's framing — "neither the off-chain helper nor `NitroValidator` enforce a shorter window" — is technically correct about `NitroValidator` in isolation, but `NitroValidator` is never called outside `TEERegistrationLib`, which is the only consumer and adds the 1h cap one layer up.

The off-chain `verifyTeeAttestation` helper indeed has no document-age cap, but it has no production caller inside this repo — only its own unit test. The trust path for "is this signer trusted" goes through the L1 binding map (`DESIGN.md`: _"the source of truth for whether the bridge trusts a given signer is the L1 portal's binding map"_), not through the off-chain helper. Even if it were wired into a trust path, the same key-bound `user_data` + permissionless L1 registration analysis from finding #4 keeps replay impact bounded.

**Action:** no change. Optionally add `maxAgeMs` to `verifyTeeAttestation` as defense-in-depth before any external consumer wires it into a trust path.

---

## 6 — `--attach-console` exposes enclave stderr (including stack traces) to operator

**Severity:** MEDIUM
**Blog item:** _Error Message Genericity: Keep enclave error responses generic to prevent inference attacks_ / _Precise Time Exposure: parent instances can measure almost system-clock-precise time_

The systemd unit runs `nitro-cli run-enclave --attach-console`, piping the enclave's stdout/stderr to the host journal (visible via `journalctl` to anyone with host access). The `logEnclaveError()` function emits full stack traces on every dispatch error. The code comment argues this is acceptable because "errors are signal, not data leakage" — but this reasoning is incompatible with an adversarial-operator threat model:

- Stack traces expose internal module paths and call chains, aiding exploit development.
- `journalctl` provides wall-clock timestamps: the operator can correlate log lines with precise timing to mount error-timing attacks (padding oracle analogues on HPKE `open()` failures, for example).
- Details about which inner RPC method failed and why help an attacker probe the signing logic.

**Affected files:**

- `enclave/systemd/oxide-tee-enclave.service:12` — `--attach-console`
- `yarn-project/tee-enclave/src/rpc.ts:212–215` — `console.error(..., e.stack ?? e.message)`

**Fix:** Remove `--attach-console` in production. Reduce `logEnclaveError` to a single generic line (`"[oxide-tee] dispatch error [stage]"`) with no message or stack content. If diagnostics are essential, route them through an encrypted audit channel.

## Response

**Status:** Original framing missed the cause; real issue is a measurement-chain bypass
**Severity (revised):** CRITICAL

The finding's stated mechanism — operator-visible stderr / journal leak — is a downstream symptom, not the root cause. nitro-cli ≥ 1.2.1 treats `--attach-console` as implying `--debug-mode`. AWS Nitro zeros every PCR in debug mode, so a debug-mode enclave's attestation reports `PCR0 = 0x00…00`. A deploy that approves whatever PCR0 the live attestation reports therefore approves `keccak256(48 zero bytes) = 0xc980e591…` on-chain rather than the keccak of the real EIF measurement. With that hash in the allow-list, any party can build an EIF with arbitrary code, boot it in debug mode on any Nitro host, attest, and `registerTee` as a peer signer — the L1 measurement check no-ops. A registry layer that publishes a "predicted PCR0" from `describe-eif` on the host (without re-deriving from the live attestation) hides the asymmetry: the published hash looks plausible while the on-chain trust binds to the debug sentinel.

**Countermeasures:**

- The enclave launch invocation no longer passes `--attach-console`; enclaves boot outside debug mode and emit real PCRs.
- The portal's PCR0 allow-list refuses the debug-mode sentinel (`keccak256` of 48 zero bytes) explicitly, so the same misconfig can never poison a future portal.
- The registration step cross-checks the raw PCR0 inside the live attestation against the EIF-time measurement captured during host staging; mismatch aborts the deploy before any approval call.

The stderr / stack-trace leak the original finding flagged is not an issue on its own. Console attachment is only possible in debug mode, and a debug-mode enclave reports all-zero PCRs, so it cannot be approved by the portal (now also enforced by the sentinel rejection above). The two states are mutually exclusive: any enclave whose stderr is operator-visible is structurally outside the trust set and holds no key material or user data whose disclosure would matter.

---

## 7 — Clock source not verified at enclave boot

**Severity:** LOW
**Blog item:** _KVM-Clock Selection: Ensure that `current_clocksource` is set to `kvm-clock`_

The enclave does not read `/sys/devices/system/clocksource/clocksource0/current_clocksource` to assert `kvm-clock` is active. This clock underpins certificate validity comparisons during attestation verification. An unexpected clock source (notably TSC, which the blog notes starts at an arbitrary value in virtualized environments) could cause certificate time checks to behave incorrectly.

**Fix:** Assert `kvm-clock` is active early in `startEnclave()`, before any attestation or certificate verification, and treat mismatch as a fatal boot error.

## Response

**Status:** Mechanism doesn't apply to Oxide's enclave
**Severity (revised):** INFORMATIONAL

The finding's premise is that the enclave's clocksource gates certificate validity comparisons during attestation verification. The Oxide enclave performs no certificate verification at all: the boot attestation is signed by the NSM (which sources its timestamp from the hypervisor, not the enclave's local clock), and all verification runs off-enclave — off-chain in TS helpers on client boxes, on-chain in `NitroValidator` against `block.timestamp` from Ethereum consensus. The enclave source contains no `Date.now()` / `new Date()` / cert-time calls; the only timestamp it ever reads is `header.globalVariables.timestamp` from L2 block headers, which is rollup-consensus-driven. The Nitro kernel defaults to `kvm-clock`, and switching to TSC would require explicit kernel-boot-parameter action by the operator — outside the trust model.

**Action:** downgrade to INFORMATIONAL. A cheap defense-in-depth check was still added — `enclave/start.sh` asserts `current_clocksource == kvm-clock` before exec'ing node, mirroring the `nsm-hwrng` check from finding #2. Catches regressions even though no security boundary depends on it today.

---

## 8 — VSOCK bridge socat binds to all interfaces, not loopback

**Severity:** LOW
**Blog item:** _(general network isolation / least-privilege networking)_

The socat bridge service uses:

```
ExecStart=/usr/bin/socat TCP-LISTEN:${OXIDE_BRIDGE_TCP_PORT},reuseaddr,fork VSOCK-CONNECT:...
```

Without an explicit `bind=127.0.0.1`, socat listens on `0.0.0.0:5001`. The EC2 security group blocks external inbound access on this port, but any process on the host or any VPC peer with L3 reachability (via misconfigured routing, NAT, or VPC peering) can reach the raw VSOCK bridge directly — bypassing the proxy's 16 MB body-size limit, the 60 s timeout, and any future rate limiting on the proxy.

**Fix:** Add `bind=127.0.0.1` to the socat listen options:

```
ExecStart=/usr/bin/socat TCP-LISTEN:${OXIDE_BRIDGE_TCP_PORT},reuseaddr,fork,bind=127.0.0.1 VSOCK-CONNECT:...
```

## Response

**Status:** Fix applied; underlying threat already bounded by the threat model
**Severity (revised):** INFORMATIONAL

Real impact under the trust model was small: the security group blocks inbound 5001, and the operator is already adversarial — they can hit `127.0.0.1:5001` directly regardless of bind, send arbitrary bytes over VSOCK, or stop the service entirely. The `bind=127.0.0.1` doesn't change the security boundary; it only narrows the blast radius if the security group is ever misconfigured (VPC peering, routing change, SG drift). Cheap defense-in-depth, so applied. The proxy's body-size + timeout limits remain bypassable by any host-local process either way — that's outside the trust model per finding #1.

**Action:** `bind=127.0.0.1` added to the socat `TCP-LISTEN` options.

---

## 9 — SSH default CIDR is `0.0.0.0/0` in the CloudFormation template

**Severity:** LOW
**Blog item:** _External Attack Vectors: Account for internet-sourced attacks if EC2 forwards user traffic_

`AllowedSshCidr` defaults to `0.0.0.0/0`. The parent EC2 is the adversarial boundary in the threat model; a broader SSH attack surface increases the probability of independent host compromise.

**Affected code — `enclave/aws/stack.yaml`:**

```yaml
AllowedSshCidr:
  Type: String
  Default: 0.0.0.0/0
  Description: >-
    CIDR allowed to SSH (port 22). Default is open since SSH is key-only on AL2023; ...
```

**Fix:** Remove the default value entirely to force explicit supply during `aws cloudformation deploy`, or default to a restricted RFC 1918 range.

## Response

Infrastructure code to be changed: rejected.

---

## 10 — PCR lock state not verified at boot

**Severity:** LOW
**Blog item:** _PCR Lock State Verification: Check lock status before extending or consulting Platform Configuration Registers_

The enclave calls `nsm-attest` to generate the boot attestation but never issues an NSM `DescribePCR` request to confirm PCRs 0–2 are in a locked state. AWS guarantees this automatically, but an explicit check provides defense-in-depth and would detect any unexpected PCR state before the enclave accepts signing requests.

**Fix:** Extend `nsm-attest.c` (or add a separate helper) to issue an NSM `DescribePCR` call for registers 0–2 at startup. Assert each returns `locked: true` and abort if not.

## Response

**Status:** Fix applied

`enclave/start.sh` invokes `/usr/bin/nsm-describe-pcrs` before the Node app generates its keypairs. The helper issues NSM `DescribePCR` for indices 0..2 via the `aws-nitro-enclaves-nsm-api` crate; a non-zero exit (any PCR returning `lock=false`, or an NSM error / unexpected response) aborts `start.sh` and the enclave never reaches the signing path. The lock bit is set by the hypervisor before user code runs and is independent of `--debug-mode`: only the PCR _data_ is zeroed in debug, the lock state is the same in both modes.

The check is defense-in-depth — it fires only on a kernel/hypervisor regression where post-boot PCR mutation became possible, ruling out a class of attacks where in-enclave code could otherwise extend a PCR to mask its presence in a subsequent attestation.

**Action:** `enclave/nsm-attest/src/bin/nsm-describe-pcrs.rs` ships as a statically-linked musl binary alongside `nsm-attest`; `enclave/start.sh` invokes it as a fatal pre-flight. DESIGN.md describes the boot-time guarantee.

---

## Items checked — no violation found

| Blog item                         | Verdict | Notes                                                                                                                                 |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| End-to-end authentication         | Pass    | HPKE RFC 9180 (X25519 + ChaCha20-Poly1305); operator sees only ciphertext for all `sign*` calls                                       |
| RSA avoidance                     | Pass    | ECDSA P-384 and X25519 throughout; no RSA anywhere in the codebase                                                                    |
| Request / frame body size limits  | Pass    | Proxy enforces 16 MB (`proxy.ts:25`); `FrameReader` enforces the same limit independently (`framing.ts:4`)                            |
| `getrandom` vs `nsm_get_random`   | Pass    | `nsm-attest.c` does not call `nsm_get_random`; all JS randomness goes through the kernel entropy mixer via Node `crypto` / Web Crypto |
| Avoid direct `/dev/hwrng` access  | Pass    | No user-space `/dev/hwrng` reads anywhere                                                                                             |
| Persistent storage / data sealing | Pass    | All keys are intentionally ephemeral in-memory; no sealing surface exists                                                             |
| Encrypted-in-encrypted rejection  | Pass    | `dispatchInner` throws on doubly-encrypted payloads (`rpc.ts:185–187`)                                                                |
| Zero-length read / EINTR loop     | Pass    | Not applicable — Node.js event loop; no raw `recv()` calls                                                                            |
| Socket type `SOCK_STREAM`         | Pass    | Default throughout; no `SOCK_DGRAM` anywhere                                                                                          |
