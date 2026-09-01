# Malicious-host security audit of the oxide TEE boundary

Date: 2026-08-29. Commit: `cc05775`.

## 0. Scope, method, and headline

The audit covers everything that runs inside the Nitro enclave and every path that carries host-controlled bytes into it: the vsock/TCP framing, the JSON-RPC envelope, HPKE, the Zod parameter schemas, the signer, the DA/blob decoders, the Merkle and sponge authentication helpers, the worker pool, the boot sequence, and the L1/L2 contracts that consume the enclave's signatures. It also covers the surrounding fleet: the host proxy, the router, the registrar Lambda, the systemd units, the launch scripts, and the Terraform IAM.

Method: manual trace of every host-controlled input from the socket to the signing key, plus targeted empirical work. I pulled the pinned `@aztec/*` packages from npm and built a harness that runs the real `SpongeBlob`, `Fr`, `GrumpkinScalar`, and `secp256k1` code so the crypto claims are measured rather than assumed. `security-audit/repro/` reproduces finding H-1 against the real enclave build: a runnable PoC, a regression test, and a validated fix.

**Headline answer to section 9:** an attacker who controls only the parent cannot read enclave memory, cannot extract the signing key, and cannot make the enclave sign anything the protocol does not already allow any anonymous client to ask for. There is no Signal-equivalent primitive here, mostly for structural reasons — the enclave holds no per-client session state, no handle table, and no cross-request mutable state except one atomic counter, so the "stale reference across a lifecycle operation" class has nothing to bite on. The attacker does get availability control, transaction-shape metadata, and fleet-wide disruption.

One finding (H-1) is exactly the shape that would have changed that answer: the enclave's blob authentication can be bypassed completely for attacker-chosen inputs, confirmed by running the real code, which hands back a fabricated transaction byte for byte. It is not exploitable today — the precondition cannot be met on any path, and every L1 payout is gated twice by mechanisms independent of blob decoding — so it is a latent defect rather than a live vulnerability. Two more (H-2, H-3) mean the trust model does not hold up as written: the documented response to a compromised image does not exist in the deployed configuration, and PCR0 is not reproducible from source.

### Finding summary

| ID | Severity | Class | Title |
|---|---|---|---|
| H-1 | Medium (was High) | **Confirmed defect, not exploitable today** — see the impact analysis | Blob-sponge authentication bypass via unvalidated `cacheSize` |
| H-2 | High | Confirmed design gap | No revocation, and ownership is renounced, so the documented mitigation cannot be used |
| H-3 | High | Confirmed supply-chain gap | PCR0 is not reproducible from source over time |
| M-1 | Medium | Likely vulnerability, needs validation | Fixed-zero AEAD nonce plus unlimited request replay |
| M-2 | Medium | Confirmed weakness | Unpadded ciphertext leaks transaction shape to the host |
| M-3 | Medium | Confirmed weakness | Host IAM role can hijack any enclave's discovery record |
| M-4 | Medium | Confirmed weakness | Pre-authentication memory amplification in the enclave RPC server |
| M-5 | Medium | Defense in depth | Two independent COSE/CBOR parsers, no differential testing |
| L-1..L-9 | Low | Defense in depth | See section 5.3 |

---

## 1. Architecture and trust-boundary map

```
                    UNTRUSTED                                    │        TRUSTED (PCR0)
                                                                 │
 client ──HTTP──▶ ALB ──▶ router (Fargate)                       │
   │                        │  x-oxide-tee → Cloud Map lookup    │
   │                        ▼                                    │
   │              host proxy :8080 (EC2 parent)                  │
   │                        │ TCP 127.0.0.1:5001                 │
   │                        ▼                                    │
   │              socat VSOCK-CONNECT 16:5000 ─────────────────── │ ─▶ socat VSOCK-LISTEN:5000
   │                                                             │        │ TCP 127.0.0.1:5001
   │                                                             │        ▼
   │                                                             │   node main.js
   │                                                             │     ├─ boot: Buffer32.random() → secp256k1 key
   │                                                             │     ├─ boot: P-256 HPKE keypair
   │                                                             │     ├─ boot: /dev/nsm attestation over both
   │                                                             │     └─ N worker threads, each a full copy
   │                                                             │        of the key material
   ▼                                                             │
 L1 OxidePortal ◀── registrar Lambda (registerTee, permissionless)│
 L2 oxide_token ◀── consume_signer_registration (constant secret = 0)
```

**Inside the enclave** (`yarn-project/tee-enclave/`, `yarn-project/oxide-lib/`, plus `@aztec/*` and `secp256k1`):

- `main.ts` → `start.ts` → `worker_pool.ts` → `worker_entry.ts` → `rpc.ts` → `signer.ts`.
- The ephemeral secp256k1 signing key and the P-256 HPKE private key. Both are generated at boot and never leave.
- The portal context (`PORTAL_ADDRESS`, `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS`, `ROLLUP_VERSION`) is baked into the image as Dockerfile `ENV`, so it is inside PCR0. There is deliberately no `init` RPC (`codec.ts:22-25`). This is the single best decision in the design: the host cannot reconfigure what the enclave signs for.
- `barretenberg` WASM (Poseidon2), the `secp256k1` native addon, `@hpke/core`.

**Outside the enclave, fully attacker-controlled in this model:** the EC2 parent, `nitro-cli`, the socat bridge, the host proxy, the CloudWatch agent, the probe and drain agents, and the instance IAM role. The router and registrar Lambda run in separate roles but are also untrusted for enclave-boundary purposes.

**Not the enclave's trust boundary but load-bearing for it:** `l1-contracts/src/core/OxidePortal.sol` and `TEERegistrationLib.sol` verify the attestation on chain and decide which enclave keys are authorized. The L2 `oxide_token_contract` holds the mirrored `approved_signers` map.

### The key structural property

The enclave is a **stateless verifier**. It keeps nothing between requests except one `SharedArrayBuffer` signature counter. Every request carries its own witnesses, and the enclave checks them against a root of trust that the *caller* supplies (`operation.anchorBlockHeader`, `input.archiveRoot`, `input.frozenArchiveRoot`), which is marked with `publicInput()` (`constrained.ts:17`) and is validated later on L1 or L2 — never by the enclave.

That is a sound split, and it is what makes the Signal attack pattern inapplicable. It also means the enclave's signature is worth exactly as much as the on-chain check of the anchor, and no more. Note that `Constrained<T>` is a compile-time brand only; it has no runtime effect.

---

## 2. Host capability inventory

What a malicious parent can do:

1. **Full control of the byte stream in both directions.** Send arbitrary bytes on vsock 5000, any number of connections, any framing, any interleaving. Drop, delay, reorder, duplicate, or truncate anything. Return any response to any client.
2. **Replay.** Capture a client's sealed request and re-send it to the enclave any number of times. The enclave is stateless, so it re-executes and re-seals. See M-1.
3. **Lifecycle control.** Start, stop, and restart the enclave at will (`systemctl`, `nitro-cli terminate-enclave`). Every restart mints a fresh keypair and resets the signature budget. `Restart=on-failure` in `oxide-tee-enclave.service` makes crash-restart automatic.
4. **Resource control.** `ENCLAVE_CPU_COUNT` and `ENCLAVE_MEMORY_MIB` in `/etc/default/oxide-tee-enclave` are written by `fleet_boot.sh` on the host. CPU count determines the worker count via `availableParallelism()` (`start.ts:59`).
5. **Time.** The enclave clocksource is `kvm-clock`, which the hypervisor supplies. `start.sh` asserts the clocksource but the value is still host-influenced. Verified: no enclave code path reads the clock (`grep` for `Date.now`, `new Date`, `performance.now`, `hrtime` across `tee-enclave/src` and `oxide-lib/src` returns only the unused `verify_nitro_attestation.ts`).
6. **Boot-image selection.** The host chooses which EIF to run and whether to pass `--debug-mode`. Debug mode zeroes PCR0, which is refused in two independent places, so this is a dead end (see P-4).
7. **AWS capability via the instance profile.** `s3:GetObject` on the EIF bucket, `kms:Decrypt`, ECR read, SSM Session Manager, `autoscaling:SetInstanceHealth` on any `oxide:tier=tee-host` instance, and `servicediscovery:RegisterInstance` / `DeregisterInstance` / `UpdateInstanceCustomHealthStatus` on **`Resource: "*"`**. See M-3.
8. **Clone launch.** Because the EIF is retrievable and `registerTee` is permissionless, the attacker can run any number of correctly measured clones on their own hardware and register them. See section 7.

What a malicious parent **cannot** do:

- Read or write enclave memory. Nitro gives the enclave a carved-out memory region that the parent cannot map. No `nitro-cli` command exposes it.
- Set environment variables in the enclave. `nitro-cli run-enclave` takes no env; the EIF carries the image's `ENV` and it is measured. This is what stops the `SEED` problem in L-3 from being live.
- Influence the enclave's randomness. `start.sh` asserts `rng_current == nsm-hwrng` before any key is generated.
- Reach `127.0.0.1:5001` inside the enclave except through the vsock bridge.
- Cause the enclave to make an outbound connection. There is none: the CRS is baked in, `srsSize: 1`, and the attestation helper talks only to `/dev/nsm`.

---

## 3. Attack-surface inventory

There are exactly two entry points and five methods.

**Transport:** one framed request per TCP connection (`rpc.ts:107-146`). Frame is `[4-byte BE length][JSON]`, cap 160 MB (`framing.ts:6`).

**Envelope** (`codec.ts:62-101`): either `{method: "encrypted", payload: base64}` or `{method, params}`. Only `getAttestation` is allowed in plaintext (`rpc.ts:40`, enforced at `rpc.ts:181`). Encrypted-inside-encrypted is rejected (`rpc.ts:198-200`).

| Method | Auth | Host-controlled inputs of interest |
|---|---|---|
| `getAttestation` | none, plaintext | none |
| `signTokenOperation` | HPKE seal only | `anchorBlockHeader` (unverified public input), up to `MAX_NULLIFIERS_PER_TX` spends each carrying a full `TxEffectsAtAnchorHints` (block headers, sponge state, up to `SpongeBlob.MAX_FIELDS` blob fields, archive witnesses, public-data witness), created notes, deposits, withdrawals |
| `signWithdrawalFinalization` | HPKE seal only | `archiveRoot` (public input, checked on L1), archived tx-effects hints, signature, withdrawal, witnesses |
| `signFrozenNotesRefundFinalization` | HPKE seal only | `frozenArchiveRoot`, `frozenTip` header, up to 10 note spends, low-nullifier witnesses, Grumpkin auth signatures, `fbpkM` points, `processorTip`, `l1Recipient` |
| `signFrozenDepositRefundFinalization` | HPKE seal only | as above, plus deposit preimage and message witness |
| `signUnprocessedDepositRefundFinalization` | HPKE seal only | as above, plus `messageLeafIndex` |

There is no client authentication at all, by design and as the README states. Anyone who can reach the endpoint can call every signing method. The host therefore gains no *authority* it did not already have; what it gains is replay, ordering, concurrency, and lifecycle control.

**Sub-parsers reached from those inputs:** Zod schemas in `types.ts`; `MembershipWitness.fromBuffer` / `SiblingPath.fromBuffer`; `CompleteAddress.fromString` (async transform); `SpongeBlob` / `Poseidon2Sponge` reconstruction; `decodeBlockBlobData` (`@aztec/blob-lib`); `TxEffect.fromTxBlobData`; the private-log tag scan in `da_extractors.ts`; Poseidon2 in the barretenberg WASM; ECDSA verify in the `secp256k1` native addon.

---

## 4. Findings — High

### H-1 (Medium, re-rated from High). Blob-sponge authentication bypass via unvalidated `Poseidon2Sponge.cacheSize`

**Status: CONFIRMED DEFECT, NOT EXPLOITABLE TODAY.** Re-rated after tracing the full consequence chain — see "Impact" below. The first pass rated this High on the strength of the broken authentication routine. That overstates it: there is no path to fund loss, and there would not be one even if the blocking invariant moved, because every L1 payout is gated twice.

**Reproduction.** Reproduced end to end against the real enclave build. Runnable proof: `security-audit/repro/h1_sponge_bypass.mjs` (exit 0 = vulnerability present). Regression test: `security-audit/repro/h1_regression.test.ts`. Validated fix: `security-audit/repro/h1_fix.patch`.

**Files.** `yarn-project/oxide-lib/src/types.ts:144-161` (schema), `yarn-project/tee-enclave/src/verify_and_decode_tx_effects.ts:95-121` and `124-177` (the two checks), `@aztec/blob-lib` `sponge_blob.js` (`Poseidon2Sponge.absorb` / `performDuplex`).

**What the code intends.** The enclave has no chain access, so it authenticates a block's DA blob stream by replaying the checkpoint's Poseidon2 sponge across two checks:

```
check A  (verifyPreviousBlockEndSponge)     squeeze(clone(S))            == previousBlockHeader.spongeBlobHash
check B  (verifyAndDecodeBlockBlobFields)   squeeze(absorb(clone(S), F)) == txBlockHeader.spongeBlobHash
```

`S` is `hints.previousBlockEndSpongeBlob` and `F` is `hints.blockBlobFields`, both caller-supplied. The source comment at `verify_and_decode_tx_effects.ts:161` calls this "the core soundness check — without it, the attacker could forge any sponge state."

**The bug.** `S` is rebuilt from raw caller input with no bounds on the sponge's internal counters:

```ts
// types.ts:144-153
const poseidon2SpongeSchema = z.object({
  cache: boundedArray(schemas.Fr, 3, 'sponge.cache', { exact: true }),
  state: boundedArray(schemas.Fr, 4, 'sponge.state', { exact: true }),
  cacheSize: schemas.Integer,   // <-- z.coerce.number().int(): no minimum, no maximum
  squeezeMode: z.boolean(),
}).transform(...)
```

A Poseidon2 sponge only behaves for `cacheSize` in `[0, 3]`. At `cacheSize = 0xFFFFFFFF` — one past the largest valid JavaScript array index — `absorb` evaluates

```js
if (this.cacheSize == this.cache.length) { performDuplex(); this.cache[0] = field; this.cacheSize = 1; }
else { this.cache[this.cacheSize++] = field; }
```

and `this.cache[0xFFFFFFFF] = field` creates a *string property* rather than an element. `cache.length` stays 3, `cacheSize` keeps climbing, the equality never fires again, **the sponge never duplexes, and every absorbed field is discarded.** Check B then recomputes exactly what check A computed, for any `F`.

**The forgery is universal and needs no cryptographic work.** `performDuplex` folds `cache[i]` into `state[i]` only for `i < cacheSize`, and caps that loop at `cache.length`. Raising `cacheSize` from its genuine value `c` to `0xFFFFFFFF` therefore folds in `cache[c..2]` as well — stale slots the honest sponge skips. Zeroing exactly those slots makes the forged sponge squeeze to a bit-identical hash:

```js
function forgeSponge(genuine) {                       // genuine state is public: blob data is DA
  const g = genuine.clone();
  const cache = [0, 1, 2].map(i => (i < g.sponge.cacheSize ? g.sponge.cache[i] : Fr.ZERO));
  return new SpongeBlob(new Poseidon2Sponge(cache, [...g.sponge.state], 0xFFFFFFFF, false), 0);
}
```

Measured at every boundary of a four-block checkpoint, for genuine `cacheSize` of 3, 1 and 3: the forged sponge satisfies check A in all cases. No Poseidon2 inversion, no brute force, no dependence on the genuine `cacheSize` happening to be 3.

**Measured results** (`node security-audit/repro/h1_sponge_bypass.mjs`, against `tee-enclave/dest/` built from this commit):

| # | Claim | Result |
|---|---|---|
| §0 | The real `TxEffectsHintsSchema` accepts `cacheSize: 4294967295` from a `jsonStringify`'d wire payload, and the value survives into the `SpongeBlob` instance | PASS |
| §1 | Honest sponge + honest fields accepted; honest sponge + fabricated fields rejected (`Sponge blob hash mismatch`) | PASS |
| §2 | Forged sponge satisfies check A at every block boundary | PASS |
| §2 | `verifyAndDecodeBlockBlobFields` accepts fabricated streams of 13, 25 and 286 fields under the forged sponge, decoding 1, 3 and 40 fabricated txs | PASS |
| §3 | `verifyAndDecodeArchivedTxEffects` — the real entry point — over a real `ARCHIVE_HEIGHT=30` tree returns the attacker's chosen `TxEffect` byte for byte (`fee=0xdeadbeef`, `noteHashes=[0xf00d1,0xf00d2]`, `nullifiers=[0xbad1]`) | PASS |
| §4 | An empty block still contributes 6 block-end fields, and no two consecutive honest blocks share a `spongeBlobHash` | PASS |
| §5 | `0xFFFFFFFF` is the only usable value: 4 … 2^32-2 throw on an array hole, negatives and larger values are rejected by `clone()`'s UInt32BE round trip | PASS |

**Exploit sequence.**

1. Pick a target operation where the enclave must authenticate a tx's effects — say a frozen-notes refund over a note the attacker does not own.
2. Replay public DA data to reconstruct the genuine end-of-block sponge for a real block `n` in the frozen archive.
3. Zero `cache[c..2]`, set `cacheSize = 4294967295` and `numAbsorbedFields = 0`.
4. Supply real headers for blocks `n` and `n+1` with valid archive witnesses, and a fabricated `blockBlobFields` encoding whatever note hashes, nullifiers, TEE metadata and withdrawal messages are wanted.
5. Check A passes (the forged sponge squeezes to `spongeBlobHash(n)`); check B passes (the fabricated fields are ignored, so it yields the same value).
6. `decodeBlockBlobData` parses the fabricated stream and the enclave signs against effects that were never on chain.

**What stops it today, measured rather than assumed.** Because the bug collapses both checks onto one value, step 5 requires `previousBlockHeader.spongeBlobHash == txBlockHeader.spongeBlobHash`. Every block appends a block-end record to the checkpoint stream — measured at exactly 6 fields (`NUM_BLOCK_END_BLOB_FIELDS`; 7 for the first block in a checkpoint) — so the running sponge always advances and no two consecutive real blocks share that hash. On every path where the enclave's signature is worth anything on chain, both headers must be members of a real archive root:

- `signWithdrawalFinalization` — `archiveRoot` is checked on L1 against `ROLLUP.archiveAt(checkpointNumber)`.
- all three refund paths — `frozenArchiveRoot` is checked on L1 against `$freezeArchive`.
- `signTokenOperation` — the anchor is attacker-chosen, so the precondition *is* satisfiable, but a forged anchor already makes the signature worthless because L2 checks the anchor block hash is real at note sync.

The PoC pins this precisely: with two genuine consecutive headers the forged sponge is still rejected (case §3.3), and only when the two committed hashes are made equal does the enclave hand back the fabricated transaction (case §3.4). The other branch of `verifyPreviousBlockEndSponge` — first block in a checkpoint — compares the sponge byte for byte against `SpongeBlob.init()`, so it is immune.

**Impact — what an attacker can actually do with this.**

Today: nothing. There is no fund loss, no privacy loss, and no denial of service worth the name. Two independent reasons, both verified:

*First, the precondition cannot be met on any path.* The bug collapses both sponge checks onto one value, so it needs two consecutive same-slot blocks with an identical `spongeBlobHash`, and every block emits at least 6 block-end fields. The attacker cannot dodge that by supplying a fabricated archive, because the archive root is reached through the operation's root of trust and both options fail:

- **Real anchor or archive root** — `signWithdrawalFinalization` (`ROLLUP.archiveAt`), the three refund paths (`$freezeArchive`), and `signTokenOperation` with a genuine anchor all resolve to a real archive. Both headers must then be real blocks, so the hashes differ and the forgery is rejected. The PoC demonstrates this case directly.
- **Fabricated anchor** — the precondition is trivially satisfiable, but the signature commits to `anchorBlockHash`, and L2 drops any note whose anchor is not in the chain (`oxide_token_contract/src/delivery.nr:231-241`). The signature is worthless.

There is no third option: a real root blocks the forgery, a fake root produces an unusable signature.

*Second, even a fully exploitable version would not move funds by itself.* Every L1 payout path requires the TEE signature **and** a second gate that does not depend on blob decoding at all:

| Path | Gate 1 | Gate 2 |
|---|---|---|
| `_runWithdraw` | `_validateWithdrawalTeeSignature` | `OUTBOX.consume` against a proven epoch |
| `_runRefundFrozenNotes` | `_assertTeeActive(signer)` | `FROZEN_NOTES_REFUND_VERIFIER.verify` |
| `_runRefundFrozenDeposit` | `_assertTeeActive(signer)` | `FROZEN_DEPOSIT_REFUND_VERIFIER.verify` |
| `_runRefundUnprocessedDeposit` | `_validateUnprocessedDepositRefundTeeSignature` | `UNPROCESSED_DEPOSIT_REFUND_VERIFIER.verify` |

The refund circuits contain no reference to a sponge, to blob data, or to tx effects — `grep` across `frozen_notes_refund`, `frozen_deposit_refund`, `unprocessed_deposit_refund` and `refund_lib` returns nothing. `frozen_notes_refund/src/main.nr:93-105` proves a note exists by `check_membership` in the note hash tree at the frozen tip, proves the nullifier absent, and checks the owner's `fbsk_m` signature. A forged blob stream cannot produce a note-hash-tree membership proof, so the second gate holds independently.

**Why it is still worth fixing.** The authentication routine is broken, and `markConstrained(...)` at `verify_and_decode_tx_effects.ts:120` and `:173` brands values that were not constrained. What holds the line is a numeric invariant of a third-party encoding that the enclave neither checks nor mentions, in a package upgraded on the normal dependency cadence. Three ordinary changes would move it: a block that contributes zero blob fields, a change to the block-end encoding, or a refactor that decouples the two sponge checks or introduces a path where the caller supplies both headers under a real archive root. The fix is small, validated, and causes no regressions, so there is no reason to carry the risk.

**Priority.** Normal development cycle. This does not warrant an incident, a hotfix, or a redeploy of the enclave on its own account — fold it into the next EIF build.

**Fix — two parts. The schema bound alone is not sufficient.**

Part 1 bounds the sponge at the wire:

```ts
cacheSize: schemas.Integer.refine(
  n => Number.isInteger(n) && n >= 0 && n <= 3, 'sponge.cacheSize must be in [0, 3]'),
squeezeMode: z.literal(false),
numAbsorbedFields: schemas.Integer.refine(
  n => Number.isInteger(n) && n >= 0 && n <= SpongeBlob.MAX_FIELDS, 'sponge.numAbsorbedFields out of range'),
```

Part 2 makes the authenticating function self-defending, because a schema bound cannot help any caller that constructs the object in process. This was found by writing the regression test: with only Part 1 applied, the test asserting that `verifyAndDecodeBlockBlobFields` refuses a poisoned sponge still failed.

```ts
function assertUsableSpongeState(spongeBlob: SpongeBlob): void {
  const { cacheSize, squeezeMode } = spongeBlob.sponge;
  if (!Number.isInteger(cacheSize) || cacheSize < 0 || cacheSize > SPONGE_RATE) {
    throw new Error(`Sponge cacheSize ${cacheSize} is outside [0, ${SPONGE_RATE}]`);
  }
  if (squeezeMode) { throw new Error('Sponge has already been squeezed'); }
  const { numAbsorbedFields } = spongeBlob;
  if (!Number.isInteger(numAbsorbedFields) || numAbsorbedFields < 0 || numAbsorbedFields > SpongeBlob.MAX_FIELDS) {
    throw new Error(`Sponge numAbsorbedFields ${numAbsorbedFields} is outside [0, ${SpongeBlob.MAX_FIELDS}]`);
  }
}
```

Both parts are in `security-audit/repro/h1_fix.patch`. Applied together they were measured to cause no regressions: `@oxide/oxide-lib` 75/75 and `@oxide/tee-enclave` 42/42 pass, including the 7 new tests. Reverted, 4 of those 7 fail — so the regression test is a genuine guard rather than a restatement of current behaviour.

Also mirror the bound in the Noir refund circuits if they reconstruct a sponge from witness data the same way. The ZK proof is the second gate on L1, and it only backstops the TEE signature if it does not share the defect.

### H-2 (High). No revocation, and the deploy renounces ownership, so the documented mitigation does not exist

**Files.** `l1-contracts/src/core/OxidePortal.sol:145-151` (`approveTeePcr0`), `:369-380` (`freeze`), `:749-758` (`isTeeActive` / `_assertTeeActive`), `yarn-project/scripts/src/deploy/register_enclave.ts:85-90` (`renounceOwnership`).

`approveTeePcr0` carries this comment:

> The allow-list is append-only: once approved, a PCR0 remains approved for the lifetime of the portal. To stop trusting a measurement after the fact, the owner must `freeze` the portal and let users recover funds through the refund.

That mitigation is not available in the deployed configuration. `register_enclave.ts` approves the PCR0 and then calls `renounceOwnership()` in the same step, which sets `owner()` to `address(0)`. `freeze()` reads:

```solidity
if (msg.sender != owner()) {
  IHaveVersion canonicalRollup = REGISTRY.getCanonicalRollup();
  require(address(canonicalRollup) != address(ROLLUP), Errors.OxidePortal__RollupStillCanonical());
}
```

With `owner() == address(0)`, no real transaction can take the owner branch, so **every** caller must prove the rollup is no longer canonical. While the rollup is canonical there is no way to freeze.

Combined with the fact that a TEE binding is permanent — `isTeeActive` is just `pcr0Hash != 0`, there is no `removeTee` and no PCR0 un-approval — the consequence is: if a vulnerability is found in an approved EIF, or any enclave key is ever exposed, there is no on-chain action that stops it. Every enclave ever registered under that measurement stays authorized for the life of the portal, including the keys of enclaves that have long since been terminated.

**Fix.** Pick one and make the documentation match:

- Keep an owner (a timelock or multisig) with only `freeze` authority, and renounce the rest. This preserves the "append-only PCR0 plus emergency freeze" story the comment describes.
- Or add a guardian role that can call `freeze()` and can move a PCR0 from approved to revoked, with a per-TEE `revokeTee(address)`. Registration stays permissionless; revocation does not.
- Or, at minimum, correct the comment in `approveTeePcr0` and the deploy docs to state plainly that the deployment has no kill switch.

### H-3 (High). The enclave image is not reproducible from source over time, so PCR0 is not independently verifiable

**Files.** `enclave/Dockerfile` (runtime stage), `enclave/test/reproduce.sh`.

PCR0 is the only authorization credential in the system. `registerTee` is permissionless and gated purely on `_approvedPcr0[pcr0Hash]`, and clients accept an enclave because `portal.isPcr0Approved(binding.pcr0Hash)` returns true. The entire trust model is "this measurement corresponds to this source." Two things in the build break that:

1. **Unpinned packages.** `RUN apt-get update && apt-get install -y --no-install-recommends socat curl ca-certificates iproute2` in the runtime stage takes whatever versions the Debian mirror serves that day. Package contents land in the image and therefore in PCR0.
2. **Unpinned, unhashed network fetches.** The CRS download has no integrity check at all:

```dockerfile
RUN mkdir -p /app/.bb-crs && \
    curl -sf -o /app/.bb-crs/bn254_g2.dat "https://crs.aztec-cdn.foundation/g2.dat" && \
    curl -sf -H "Range: bytes=0-127" -o /app/.bb-crs/bn254_g1.dat "https://crs.aztec-cdn.foundation/g1.dat" && \
    curl -sf -o /app/.bb-crs/grumpkin_g1_v2.flat.dat "https://crs.aztec-cdn.foundation/grumpkin_g1_v2.dat"
```

Whatever `crs.aztec-cdn.foundation` returns is baked into the trusted image. There is no `sha256sum -c`. Compare this to `fleet_boot.sh`, which does check the EIF hash — the discipline exists elsewhere in the codebase but not here.

`enclave/test/reproduce.sh` does not catch either problem. It runs two builds back to back on the same machine, so both pick up the same mirror snapshot and the same CDN bytes. It proves the build is deterministic given fixed inputs; it does not prove the inputs are fixed.

The practical consequence: a third party cannot check out this commit next month, rebuild, and confirm that the PCR0 the portal trusts corresponds to this source. The `Rust` stage is fine — `cargo build --locked` with a committed `Cargo.lock`, and crates.io content is hash-verified. The npm stage is fine — `yarn install --immutable`. Only the apt and CRS layers are unpinned.

**Fix.**

- Pin apt packages to exact versions (`socat=1.7.4.4-2`, …) or build against a snapshot.debian.org URL frozen at a dated snapshot.
- Pin the CRS by digest. Commit the expected SHA-256 of each of the three files and add `echo "<sha>  <path>" | sha256sum -c -` after each `curl`. Better still, publish the three files as an OCI artifact pinned by digest and `COPY --from`, so the build has no network dependency at all.
- Extend `reproduce.sh` (or add a CI job) that rebuilds a *previously published* commit and asserts the recorded PCR0, rather than only comparing two same-session builds.
- Publish PCR0 alongside the commit SHA and the exact build inputs so the measurement is checkable.

---

## 5. Findings — Medium and Low

### 5.1 Medium

#### M-1 (Medium, needs validation). Fixed-zero AEAD nonce combined with unlimited request replay

**Files.** `yarn-project/oxide-lib/src/encryption.ts:139-153`, `yarn-project/tee-enclave/src/rpc.ts:187-192`.

The response is a single AES-128-GCM message under a key exported from the HPKE context, with a hard-coded all-zero nonce:

```ts
// The response is a single AEAD message keyed by an HPKE-exported secret; the export is unique
// to this HPKE context (which is unique to this request's enc), so a fixed-zero nonce is safe.
const RESPONSE_NONCE = new Uint8Array(12);
```

The reasoning is right as far as it goes, but it silently depends on an invariant nobody enforces: **exactly one response is ever sealed per HPKE context.** The enclave is stateless. It will open the same `enc` and re-derive the same export key every time the same sealed request arrives, and a malicious host can replay a captured request as often as it likes. If two replays ever produce *different* response plaintexts, that is AES-GCM nonce reuse under an identical key: the XOR of the two plaintexts falls out, and the GHASH subkey is recoverable.

The enclave is close to deterministic, which is what keeps this from being live. libsecp256k1 signs with RFC 6979, so signatures repeat. The only cross-request mutable state is the signature budget (`signature_budget.ts`), so the only divergence window I found is the budget boundary: one replay lands on the last unit and returns signatures, the next returns `{"ok":false,"error":"signature budget exhausted"}`. Because the error text is short and fully known to the attacker, recovering it recovers the real response in the clear.

Exploiting that requires replaying a *victim's* captured request within a one-request window of a budget whose limit is jittered (`limit - randomInt(0, limit/10)`) and unknown, and racing the shutdown that `onSignatureBudgetExhausted` triggers. Concurrency helps the attacker: two identical replays dispatched to different workers can straddle the boundary, since the pool sends each to the least-loaded worker (`worker_pool.ts:53-62`). I did not build this end to end — that is the additional experiment needed to move this from "likely" to "confirmed".

I am reporting it at Medium regardless, because the fix is two lines and the argument protecting it today is an accident rather than a design.

**Fix.** Make the response key or nonce unique per sealing operation. Either derive the export with a per-response counter in the exporter context (`RESPONSE_EXPORT_LABEL || seq`), or generate a random 12-byte nonce and prepend it to the response ciphertext. The second is simpler and removes the invariant entirely:

```ts
async function sealResponseWithKey(rawKey: Buffer, plaintext: Buffer): Promise<Buffer> {
  const nonce = randomBytes(12);
  const aeadCtx = suite().aead.createEncryptionContext(toArrayBuffer(rawKey));
  const ct = await aeadCtx.seal(nonce, toArrayBuffer(plaintext), RESPONSE_AAD);
  return Buffer.concat([nonce, Buffer.from(ct)]);
}
```

Separately, `RESPONSE_NONCE` is a module-level mutable `Uint8Array` shared across concurrent seals. It is not mutated today, but it should be created per call.

#### M-2 (Medium). Unpadded ciphertext leaks transaction shape to the host

`codec.ts:54-59` states that "the operator only ever sees ciphertext", and `enclave/fleet/README.md` repeats that the router and host proxy "only ever move ciphertext". True, but the *sizes* are unprotected. `sealRequest` emits `enc(65) || AES-GCM(plaintext)`, and GCM ciphertext is exactly plaintext length plus 16 bytes. There is no padding anywhere on either leg.

So the host — and the router, and any network observer if the edge is plain HTTP — learns, for every private transaction:

- the request size, which scales with the number of spends and, dominantly, with the number of blob fields the spends' creation blocks contain;
- the response size, which is a direct linear function of the number of created notes and withdrawals (one `K1NoteSignature` each, plus `requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`);
- the wall-clock time, which scales with the Poseidon2 work, hence with the number of spends;
- and the `x-oxide-tee` header, which identifies the enclave, plus the client IP, which the router already meters per IP in DynamoDB.

For a privacy system this is a real leak. An observer can classify transactions by shape and correlate them with the public chain effects that follow.

**Fix.** Pad both directions to size buckets — powers of two, or a fixed ladder — before sealing, and strip the padding after opening. Bucket the response separately from the request. Terminate TLS at the ALB for every deployment so the leak is at least confined to the operator rather than the network.

#### M-3 (Medium). Host IAM role can hijack or delete any enclave's discovery record

**File.** `infra/modules/tee-fleet/main.tf:497-520`.

The statement is named `ManageOwnCloudMapRecord`, but its scope is not "own":

```hcl
statement {
  sid = "ManageOwnCloudMapRecord"
  actions = [
    "servicediscovery:RegisterInstance",
    "servicediscovery:DeregisterInstance",
    "servicediscovery:UpdateInstanceCustomHealthStatus",
    ...
  ]
  resources = ["*"]     # no condition
}
```

The neighbouring `ManageOwnLifecycle` statement *is* conditioned (`autoscaling:ResourceTag/oxide:tier == tee-host`), which shows the intent.

One compromised host can therefore, across every version and every deployment env in the account: deregister every other enclave (fleet-wide outage), mark every peer UNHEALTHY, or re-register a peer's `TEE_ADDRESS` pointing at an IP it controls.

The last one is the interesting case and it does **not** break confidentiality. A sealed request only opens under the private key of the enclave it was sealed for, so redirecting it to the attacker's host yields ciphertext the attacker cannot read. The damage is availability plus traffic analysis. Combined with `autoscaling:SetInstanceHealth`, one host can take the whole fleet down repeatedly.

**Fix.** Scope the Cloud Map statement to the version's service and to the instance's own ID. Cloud Map does not expose an instance-ID condition key directly, so the practical shape is to scope `resources` to the specific service ARN and move `RegisterInstance` out of the host role entirely — the registrar Lambda already performs admission (`registrar_handler.ts:92-97`), and the host only needs `UpdateInstanceCustomHealthStatus` and `DeregisterInstance` for the drain path.

#### M-4 (Medium). Pre-authentication memory amplification in the enclave RPC server

**Files.** `yarn-project/tee-enclave/src/rpc.ts:107-146`, `yarn-project/oxide-lib/src/framing.ts:6,24-43`.

`startRpcServer` accepts unlimited concurrent connections, sets no idle timeout, and never pauses a socket. `FrameReader` buffers every chunk until the declared length arrives, and the declared length may be up to `MAX_MESSAGE_SIZE = 160 MB`. Nothing is authenticated before the buffering happens.

A single 160 MB frame amplifies well past 160 MB inside the enclave: `Buffer.concat` copies it, `payload.toString('utf8')` materializes a string, `JSON.parse` builds the object graph, and the Zod pipeline then constructs `Fr` instances. Enclave memory is fixed at boot to `TOTAL_MIB - 3072`. A handful of concurrent max-size frames, or a few hundred slow-loris connections that declare 160 MB and dribble bytes, exhausts it.

This is availability only, and the host can already kill the enclave, so for the malicious-parent model it changes little. It matters because the same surface is reachable by remote clients through the router, where the only limit is the per-IP byte budget (2048 MB/hour by default) which the README itself calls "the fleet's DoS knob". The README also already acknowledges the general problem: "a user can send as many requests as he wants to the tee and bring it down".

**Fix.** Add a per-connection idle timeout (`socket.setTimeout`) and a concurrent-connection cap in `startRpcServer`. Track a global in-flight byte budget and reject new frames past it. Consider lowering `MAX_MESSAGE_SIZE` and streaming the spend hints instead of admitting one 160 MB JSON document.

#### M-5 (Medium, defense in depth). Two independent COSE/CBOR parsers over the same attacker-supplied bytes

**Files.** `yarn-project/oxide-lib/src/attestation/nitro_attestation/parsers.ts`, `l1-contracts/src/core/lib/NitroValidator.sol` and `Decoder.sol`.

The attestation document is parsed by a hand-written TypeScript CBOR reader in the registrar and by an independent Solidity decoder on chain. The TypeScript one is permissive: CBOR tags are unwrapped transparently (`parsers.ts:90-91`), duplicate map keys resolve last-wins through `Map.set` while `getMapValue` scans linearly, indefinite-length items are accepted, and there is no canonical-encoding check. `readArgument`'s 64-bit branch reads without a bounds check (`parsers.ts:127-131`), relying on `readBigUInt64BE` to throw, unlike its sibling `readUInt` which checks explicitly.

I did not find an exploitable differential, and the structural reason is good: L1 is authoritative for everything that matters. `TEERegistrationLib.validatePcr0` and `validateUserData` re-extract PCR0 and `user_data` from the calldata with the Solidity decoder, and `getCertStagingEntries`' assumption that `caBundle[0]` is the pinned root is enforced on chain by `CertManager`'s "parent cert unverified" check. The TypeScript side only prepares calldata.

It stays on the list because a parser differential in this position is a classic source of measurement confusion, and there is no differential test between the two implementations.

**Fix.** Add a differential fuzz test that feeds random and mutated documents to both decoders and asserts they agree or both reject. Reject non-canonical CBOR in the TypeScript reader (no tags, definite lengths only, no duplicate map keys, canonical integer encoding). Add the missing bounds check at `parsers.ts:128`.

### 5.2 Note on scope

The findings below are real but small. They are grouped because each one is a hygiene issue rather than a break, and several are only reachable if some other check is removed first.

### 5.3 Low / defense in depth

**L-1. Prototype-chain lookup in the method allow-list.** `codec.ts:92` uses `if (!(env.method in RPC_METHODS))`. The `in` operator walks the prototype chain, so `toString`, `constructor`, `valueOf`, `hasOwnProperty`, and `__proto__` all pass the guard. Measured. It is contained: the plaintext path is then rejected by `isPlaintextAllowed` (a `Set`, which does not walk prototypes), and on the encrypted path `parseParams` dereferences `RPC_METHODS[method].params` on a function or on `Object.prototype`, gets `undefined`, and throws a `TypeError` that `dispatchInner` catches. `EnclaveSession.handle`'s `switch` has no `default` and would return `undefined` if anything ever got past that. Fix: `Object.hasOwn(RPC_METHODS, env.method)`, and add a `default: throw` to the switch.

**L-2. No tree-height assertion in Merkle verification.** `membership.ts:22-39` derives the height from `siblingPath.length` and never compares it to the tree's height. With an empty path the computed root *is* the leaf, so a caller who could supply a zero-length path would forge any membership proof by setting the leaf equal to the expected root. Measured. It is prevented today, correctly and in one place: `membershipWitnessSchema` and `siblingPathSchema` (`types.ts:106-119`) require a buffer of exactly `32 + height*32` bytes and a declared count equal to the height. One schema regression re-opens root forgery on every path in the enclave. Fix: assert `siblingPath.length === expectedHeight` inside `verifyMembership` and pass the height explicitly.

**L-3. Enclave key generation depends on an upstream RNG with a debug backdoor.** `worker_data.ts:31` generates the signing key with `Buffer32.random()`, which routes through `@aztec/foundation`'s `randomBytes`. That function checks a process-wide singleton and, **if the `SEED` environment variable is set, returns a counter** — `result[i] = this.counter >> i*8 & 0xff`. The upstream source carries `TODO(#3949): This is not safe enough for production and should be made safer or removed before mainnet.` With `SEED` set, the enclave's long-term signing key becomes a small integer.

This is not live: Nitro takes no environment from the parent, the EIF's env is baked and measured, and `grep -rn '\bSEED\b'` across `enclave/`, `deploy/`, `infra/`, `yarn-project/scripts/`, and `yarn-project/tee-enclave/` finds nothing. Without `SEED` the path is `crypto.randomBytes`, which is correct. But nothing in the enclave asserts it. Fix: fail closed at boot in `startEnclave`:

```ts
if (process.env.SEED !== undefined) {
  throw new Error('SEED is set: @aztec/foundation randomBytes would be deterministic — refusing to generate keys');
}
```

Consider generating the signing key with `node:crypto.randomBytes` directly and skipping the singleton entirely.

**L-4. Unbounded numeric schemas; the balance invariant is protected only incidentally.** `schemas.BigInt` is `z.coerce.bigint()` with no bounds, so `withdrawal.amount`, `processorTip`, `proverTip`, `deposit.amount`, and `messageLeafIndex` all admit negative values. In `validateWithdrawals` (`signer.ts:346-360`) the cap check is `withdrawal.amount > TX_AMOUNT_CAP`, which a negative value passes. A negative withdrawal amount would let the balance invariant `amountSpent + amountDeposited === amountCreated + amountWithdrawn` (`signer.ts:498-503`) be satisfied while creating notes from nothing.

It is blocked, but only by ordering: `computeWithdrawMessageHash` runs before `amountWithdrawn += withdrawal.amount`, and it calls `new Fr(amount)`, whose constructor throws on negatives and on values `>= modulus` (verified against the real `@aztec/foundation` build). Every other bigint reaches an `Fr` constructor before it reaches an accumulator, so the same accident saves each of them. Fix: bound the schemas — `schemas.BigInt.refine(v => v >= 0n && v <= TX_AMOUNT_CAP)` for amounts and tips, `>= 0n` for indices — so the invariant does not depend on statement order.

**L-5. Missing 128-bit range checks on split-field encodings.** `K1NoteSignatureSchema` and `GrumpkinPoseidonSignatureSchema` (`types.ts:434-467`) accept full `Fr` values for halves the doc comment says are "bounded to `[0, 2^128)`". `k1NoteSignatureToRS` and `TEEMetadata.publicKey()` then silently truncate to the low 16 bytes (`signer.ts:100-105`, `types.ts:739-743`), and `verifyGrumpkinPoseidonSignature` reassembles with `sLo + sHi * 2^128` (`refund_auth.ts:66-67`) with no bound. Consequences are small: out-of-range Grumpkin scalars throw in the `GrumpkinScalar` constructor rather than reducing (verified), and truncation means the enclave accepts several encodings of the same value. There is one genuine divergence: `computeSignerApprovalLeafSlot` re-canonicalizes through `splitSecpCoord`, while the Noir `validate_signer_registration` (`oxide_token_contract/src/validation.nr:172-182`) hashes the **raw** field values. A non-canonical metadata log would be approved by the enclave and rejected by L2. It is not reachable because DA tags are siloed to the emitting contract, so only the token contract can write that log. Fix: reject halves `>= 2^128` at the schema.

**L-6. No on-curve or non-identity check on `fbpkM`.** `verifyGrumpkinPoseidonSignature` (`refund_auth.ts:61-78`) computes `R = s*G + e*PK` without checking `PK`. If `PK` were the identity, every `(s, e = H(DST, (s·G).x, 0, 0, msg))` pair verifies. Not reachable for theft: `validateFbpkM` binds `fbpkM` to the note owner's address preimage, so an attacker who sets `fbpkM` to the identity only ever authorizes refunds of an account they constructed and funded themselves. Fix: assert the point is on the Grumpkin curve and is not the identity before the scalar multiplications.

**L-7. Unused attestation verifier that would be unsafe if wired in.** `verifyNitroAttestation` (`nitro_attestation/verify_nitro_attestation.ts`) never checks PCR0 — it parses it and returns it — and defaults its certificate-validity time to the attestation's *own* timestamp (`:46`), so an arbitrarily old document with an expired chain still validates. It has no freshness requirement unless the caller passes `expectedNonce`, and the enclave requests attestations with `nonce: None` (`nsm-attest/src/main.rs:28-32`). Both this and `verifyTeeAttestation` are dead outside tests — confirmed by grep across the repo — because the client verifies the on-chain binding instead (section 6). Fix: either delete them, or make PCR0 a required argument and `now` default to the caller's clock.

**L-8. RNG assertion checks the device, not the entropy.** `enclave/start.sh` verifies `/sys/devices/virtual/misc/hw_random/rng_current == nsm-hwrng`, which is a good check. It does not verify that the kernel entropy pool was actually credited from it before key generation. Fix: add a `getrandom(GRND_NONBLOCK)` probe, or read `/proc/sys/kernel/random/entropy_avail`, and abort if the pool is not initialized.

**L-9. Plain HTTP at the fleet edge.** `enclave/fleet/README.md` documents `TEE_ENCLAVE_HTTP_URL=http://<alb-dns>/rpc`, and the ALB security group opens 80 and 443 with the per-version deploy choosing between them. Confidentiality survives on HTTP because the payload is HPKE-sealed and the client validates keys against the portal rather than against the transport. But a network observer gets the M-2 metadata for free, and can steer a client's `getAttestation` to any registered enclave. Fix: require TLS for every deployment and drop the port-80 forward.

### 5.4 Things that look dangerous and are actually protected

Recording these so a future reviewer does not re-walk them.

**P-1. The `secp256k1` FFI is not raw.** `libsecp256k1_signer.ts:16` requires `secp256k1/bindings.js` specifically, which reads `module.exports = require('./lib')(new addon.Secp256k1())` — the *validated* wrapper, not the bare addon. `lib/index.js` enforces `isUint8Array('signature', sig, 64)`, `isUint8Array('message', msg32, 32)`, and `isUint8Array('public key', pubkey, [33, 65])` before every call. The module comment's stated reason for using the subpath (avoiding the silent `elliptic` fallback that `index.js` provides) is accurate. `ecdsaVerify` throws rather than returning false on an unparseable key, which fails closed.

**P-2. bb.js's shared scratch buffer cannot be corrupted by concurrent requests.** `cbindCall` writes into a pre-allocated `msgpackInputScratch` in WASM linear memory. `worker_entry.ts:10` passes `BackendType.Wasm`, and `createAsyncBackend` maps that to `useWorker = false`, i.e. direct mode on the calling thread. `callWasmExport` and `cbindCall` are fully synchronous, so the single-threaded event loop makes each call atomic and interleaving is impossible. This would break if the backend were ever switched to `WasmWorker` or if bb.js introduced an await inside `cbindCall`. Worth a comment in `worker_entry.ts` pinning the reason.

**P-3. Merkle witness lengths are pinned at the schema.** See L-2 — the runtime helper is permissive, the schema is not.

**P-4. Debug-mode enclaves cannot register.** A debug-mode Nitro enclave reports all-zero PCRs. `TEERegistrationLib.approvePcr0` refuses `DEBUG_MODE_PCR0_HASH` explicitly (`TEERegistrationLib.sol:54-57,128`), and `register_instance.ts:65-82` independently requires the live PCR0 to equal the deploy-measured value. `oxide-tee-enclave.service` does not pass `--debug-mode`. A host that boots the production EIF in debug mode gets a console, but the resulting enclave has a fresh key it cannot register and that no client will seal to.

**P-5. There is no `init` RPC and no host-supplied configuration.** The portal context comes from `ENV` baked into the image (`Dockerfile`, `start.ts:27-34`), so PCR0 commits to which deployment the enclave signs for. `LocalTeeSigner.withPortalContext` exists and would rebind that context, but grep confirms it is called only from tests and the e2e portal factory — never from `EnclaveSession`.

**P-6. There is no per-client state to corrupt.** `EnclaveSession` holds only the signer, the encryption keypair, and the attestation, all immutable. `LocalTeeSigner`'s methods use locals exclusively. Each request's HPKE context and its `sealResponse` closure are per-request locals (`rpc.ts:188-192`). The pool correlates responses by a monotonically increasing id and drops unknown ids (`worker_pool.ts:99-105`). There is no handle table, no session map, no free list, and no object the host can cause to be reused after release. This is why the Signal use-after-free pattern has no analogue here, and it should be treated as a property to preserve rather than an accident.

**P-7. Encryption cannot be downgraded.** Only `getAttestation` is allowed in plaintext (`rpc.ts:40,181`). Errors raised inside the sealed envelope are sealed (`rpc.ts:203-206`); only envelope-level and HPKE-open failures return plaintext, and those carry no private data. The client treats an unauthenticated outer response as transport failure rather than an enclave verdict (`pinned_enclave.ts:130-138`) — a genuinely good detail.

**P-8. Sponge state-bridging by inverting Poseidon2 does not work.** Separately from H-1, I checked whether an attacker can craft a `previousBlockEndSpongeBlob` that squeezes to `H_prev` and, after absorbing chosen fields, squeezes to `H_tx`. Poseidon2 is an efficiently invertible permutation, so both endpoints can be freely chosen, and the absorb chain can be walked backwards block by block. The single capacity element blocks it: at each duplex boundary `state[3]` is carried through the permutation and cannot be set independently of the rate coordinates, so bridging reduces to a meet-in-the-middle on a 254-bit value, about 2^127 work and memory. The construction is sound.

**P-9. A TEE signature alone does not move L1 funds.** Every L1 path that pays out requires a second, independent gate: `withdraw` requires `OUTBOX.consume` against a proven epoch (`OxidePortal.sol:326`), and all three refund paths require a Noir proof over the same public inputs the TEE signed (`:447-450`, `:502-505`, `:551-554`). So even full compromise of an enclave key does not by itself let an attacker withdraw. The exposure is on L2, where the TEE signature substitutes for a proof during note validation.

---

## 6. Attestation analysis

### What the attestation actually proves

The document is a COSE_Sign1 signed by the Nitro Security Module, verified on chain by `NitroValidator` through a certificate chain pinned to the AWS Nitro root. `TEERegistrationLib._validateAttestation` establishes exactly three things:

1. `pcrs[0]` hashes to a value in `$approvedTeePcr0` — the enclave is running an image whose measurement the portal owner approved.
2. `user_data == sha256("oxide-tee/v1" || pubKeyX || pubKeyY || encPubKeyX || encPubKeyY)` — those four keys were generated inside *that* image.
3. `ptrs.timestamp + maxAge >= block.timestamp` with `TEE_ATTESTATION_MAX_AGE = 1 hours` — the document is fresh. Unit handling is correct: the Nitro timestamp is milliseconds and both sides are scaled by 1000.

Plus an on-curve check on the secp256k1 point (`isOnCurveSecp256k1`), and a one-time-only binding (`AlreadyRegistered`).

### What it does not prove

**It does not prove operator identity.** `user_data` binds only the four keys. The comment at `TEERegistrationLib.sol:94-104` is explicit that deployment context is absent because "those are hard-coded into the enclave image, so PCR0 already commits to them". That is true for the *portal* context. It is not true for *who is running the enclave*. There is no operator key, no launch-time nonce from the deployment, and no attestation of the AWS account or instance identity.

**It does not prove liveness at connection time.** The enclave takes one attestation at boot with `nonce: None` (`nsm-attest/src/main.rs:30`) and serves that same document forever. There is no challenge-response.

**The client never verifies the document.** `verifyAndPin` (`fleet_signer.ts:177-202`) fetches the attestation, ignores `attestation.attestation` entirely, and validates `attestation.userData` against `portal.getTeeBinding(ethAddress)` plus `portal.isPcr0Approved`. This is sound — the on-chain binding is itself the product of a verified attestation, and the client checks all four keys byte for byte — but it is worth stating plainly: **the client's root of trust is the portal's registration state, not the attestation document.** A malicious host can return a garbage document with a legitimate enclave's `userData` and the client will accept, seal to genuine keys, and be fine.

### Can a malicious third party run an indistinguishable clone?

**Yes, completely, and by design.** The chain is:

1. `registerTee` is `external` with no access control (`OxidePortal.sol:219-232`), and the natspec says so: "Permissionlessly register a TEE whose Nitro attestation proves an approved PCR0."
2. The EIF is retrievable by anyone with the host role, and the threat model assumes the image is public.
3. The L2 half is permissionless too. `_recordBinding` sends the L1→L2 message with `OxideConstants.PORTAL_CONSTANT_SECRET_HASH`, and the preimage is `PORTAL_CONSTANT_SECRET = 0` (`oxide_constants.gen.ts`). Anyone can consume the registration message.

So a third party can launch clones on their own Nitro hardware, register them, and have them appear to clients as first-class members of the fleet. A client's `verifyAndPin` cannot distinguish them: the binding exists, the PCR0 is approved, the keys match.

Whether this is a vulnerability depends on what you believe the enclave enforces. Under the stated model — the image is trusted, an honest instance of it refuses to sign anything unsound — a clone is just another honest verifier and adds nothing. That is the design's position and it is defensible.

Two consequences deserve to be recorded explicitly:

- **The fleet's membership is not the operator's to control.** Anyone can add enclaves. Combined with M-3, an attacker who compromises one host can also steer round-robin `getAttestation` towards their own clone, and clients will seal private data to it.
- **The clone gives the attacker an unlimited, private oracle.** They can run the enclave's full verification logic at any rate, restart it to reset the signature budget, vary its CPU and memory, and observe its timing and resource behaviour, all without touching production or tripping any alarm. That is a substantial advantage for finding a bug like H-1, even though it grants no direct authority.

If operator-bound identity is ever wanted, the mechanism is to extend the `user_data` preimage with an operator public key that the enclave reads from an in-image, PCR0-measured value, or to gate `registerTee` on a signature from a registration authority while keeping PCR0 as the measurement check.

---

## 7. Secret-provisioning analysis

**There is no secret provisioning.** This is the strongest part of the design and it should be stated as a deliberate property, not an omission.

Every secret the enclave holds is generated inside it, at boot, and never leaves:

```
createEnclaveKeyMaterial()                      worker_data.ts:30-42
  signingKey       = Buffer32.random()          → crypto.randomBytes via bb.js (L-3 caveat)
  encryptionKeypair = HPKE P-256 generateKeyPair()
  attestation      = NsmAttestationProvider.attest(sha256(domain || 4 pubkeys))
```

The material is passed to workers through `workerData` structured clone (`worker_data.ts:61-83`), which stays inside the process. The P-256 private key travels as an opaque `CryptoKey` handle. Nothing is written to disk, and there is no outbound network at all: no KMS call, no `kms:Decrypt`, no `GenerateDataKey`, no attestation-gated key release. The Dockerfile's "No KMS, no outbound network" claim checks out.

**Consequences.**

- **A clone cannot obtain production secrets, because there are none to obtain.** The usual Nitro pattern — KMS releases a key when the attestation matches a PCR0 condition — is exactly where a PCR0-only policy becomes dangerous, since any clone satisfies it. That pattern is absent here, which removes the whole class.
- **A malicious parent cannot obtain the keys.** They exist only in enclave memory, which Nitro does not expose, and there is no serialization path out.
- **Killing the enclave destroys the key.** The fleet treats this correctly: `fleet_probe.sh` compares the live attested pubkey against `/var/lib/oxide-tee/boot-identity` and condemns the instance on any change, because "in-place recovery is never attempted because it is impossible".
- **The one-way flow runs the other direction, and it is the real secret exposure.** Clients send the enclave `masterNullifierHidingKey` (`SpendValidationData.masterNullifierHidingKey`, a `GrumpkinScalar`) — a user's *master* nullifier key — plus complete address preimages, note amounts, owners, and randomness. That is what makes H-1 and any future memory-disclosure bug expensive: an attacker with read access to enclave memory harvests every user's master nullifier key, which is a permanent, unrotatable privacy break across the whole protocol, not just a compromise of the enclave's own signing key.

The registrar's L1 key and the L2 operator account live in SSM and Secrets Manager, reachable only by the registrar Lambda's role. The host role has no `ssm:GetParameter` and no `secretsmanager:GetSecretValue`, so a compromised host cannot reach them. The Lambda's policy also carries an explicit `DenyRelayerKey` statement. That separation is correct.

**Confused-deputy check.** The only AWS-mediated authority a compromised host holds is the Cloud Map and autoscaling set described in M-3, plus `kms:Decrypt` scoped to the EIF key and `s3:GetObject` scoped to the EIF bucket. Neither yields a secret the enclave protects. There is no path from the enclave to a cloud credential, because the enclave has no credentials.

---

## 8. Adversarial testing performed

For each entry point I asked what a Byzantine parent could break. What I tried, and what happened:

| Attack | Result |
|---|---|
| Replay a captured sealed request N times | Works. Enclave re-executes and re-seals. Harmless except at the budget boundary → M-1 |
| Send two identical requests concurrently to force divergent responses under one HPKE key | The only known divergence is the budget boundary; not built end to end → M-1, needs validation |
| Truncated / oversized / dribbled frames, zero-length chunks, multiple frames per chunk | `FrameReader` handles all correctly (measured). Memory amplification remains → M-4 |
| Declare 160 MB and never send it, on many connections | No timeout, no cap → M-4 |
| Prototype-chain method names (`toString`, `constructor`, `__proto__`) | Passes the `in` guard, then dies safely in `parseParams` → L-1 |
| Encrypted-inside-encrypted; plaintext `sign*` | Both rejected |
| Zero-length and short Merkle sibling paths (forges any root) | Blocked by the fixed-size buffer schema → L-2 |
| Negative and oversized bigints to break the balance invariant | Blocked by `Fr`'s constructor, incidentally → L-4 |
| Out-of-range sponge `cacheSize` / `squeezeMode` / `numAbsorbedFields` | **`cacheSize = 0xFFFFFFFF` defeats blob authentication — confirmed end to end → H-1** |
| Poseidon2 inversion to bridge two sponge hashes | Blocked by the capacity element, ~2^127 → P-8 |
| Non-canonical `(hi, lo)` splits for pubkeys and signatures | Truncated silently; diverges from Noir but not reachable → L-5 |
| Identity / off-curve `fbpkM` for Schnorr forgery | Forgeable in principle, but the key is address-bound → L-6 |
| Wrong-length buffers into the `secp256k1` addon | Blocked by the package's validation layer → P-1 |
| Concurrent requests corrupting bb.js's shared WASM scratch | Impossible in direct mode → P-2 |
| Restart to reset the signature budget | Works, but each restart mints a key that must be re-registered; probe condemns the instance |
| Kill the enclave mid-operation | No persistent state to leave inconsistent |
| Boot the production EIF in debug mode to read the console | PCR0 zeroes; refused in two places → P-4 |
| Reconfigure the portal context from the host | No mechanism; baked into PCR0 → P-5 |

### Proposed Byzantine-parent test suite

These are worth adding as a permanent suite in `yarn-project/tee-enclave/src/`. Each asserts the *desired* behaviour, so H-1's test fails until the schema fix lands.

```ts
// byzantine_parent.test.ts
describe('Byzantine parent', () => {
  it('rejects a sponge whose cacheSize is outside [0, 3]', async () => {
    for (const cacheSize of [-1, 4, 100, 0xffffffff, Number.MAX_SAFE_INTEGER]) {
      await expect(TxEffectsHintsSchema.parseAsync(hintsWithSpongeCacheSize(cacheSize)))
        .rejects.toThrow(/cacheSize/);
    }
  });

  it('rejects a sponge already in squeeze mode', async () => {
    await expect(TxEffectsHintsSchema.parseAsync(hintsWithSqueezeMode(true))).rejects.toThrow();
  });

  it('never accepts blob fields that do not change the sponge hash', async () => {
    // Property: for any accepted (previousBlockEndSpongeBlob, blockBlobFields) with fields.length > 0,
    // squeeze(before) !== squeeze(after). A sponge that ignores its input cannot satisfy both checks.
  });

  it('rejects a membership witness whose sibling path is not exactly the tree height', async () => {
    for (const len of [0, 1, ARCHIVE_HEIGHT - 1, ARCHIVE_HEIGHT + 1]) {
      await expect(archiveMembershipWitnessSchema.parseAsync(witnessOfPathLength(len))).rejects.toThrow();
    }
  });

  it('rejects prototype-chain method names on both the plaintext and encrypted paths', async () => {
    for (const method of ['toString', 'constructor', '__proto__', 'valueOf']) {
      await expect(decodeRequest(JSON.stringify({ method, params: null }))).rejects.toThrow(/Unknown RPC method/);
    }
  });

  it('rejects negative and over-cap amounts, tips, and indices at the schema', async () => {
    for (const bad of [-1n, TX_AMOUNT_CAP + 1n]) {
      await expect(TokenOperationSchema.parseAsync(operationWithWithdrawalAmount(bad))).rejects.toThrow();
    }
  });

  it('produces a distinct AEAD nonce for every response sealed under one HPKE context', async () => {
    const kp = await generateEncryptionKeypair();
    const sealed = await sealRequest(kp.publicKey, Buffer.from('{}'));
    const a = await (await openRequest(kp, sealed.wirePayload)).sealResponse(Buffer.from('A'));
    const b = await (await openRequest(kp, sealed.wirePayload)).sealResponse(Buffer.from('BB'));
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false); // fails today: both nonces are zero
  });

  it('times out and caps concurrent connections that never complete a frame', async () => {
    // 200 sockets that each declare MAX_MESSAGE_SIZE and send 4 bytes; assert the server closes them.
  });
});
```

Two fuzzers are also worth building:

1. **Schema fuzzer.** Generate structurally valid `TokenOperation` and refund inputs, then mutate one numeric field at a time to boundary values (`-1`, `0`, `2^31`, `2^32-1`, `2^53-1`, `MODULUS`, `MODULUS-1`) and assert the enclave either rejects at the schema or never signs. This is the one that would have caught H-1.
2. **Attestation differential fuzzer.** Feed the same mutated COSE documents to `parsers.ts` and to `NitroValidator`, and assert both agree or both reject → M-5.

---

## 9. Signal-style attack assessment

> **Could an attacker controlling only the untrusted host/parent compromise this enclave despite the expected enclave measurement being correctly attested?**

**For confidentiality of enclave memory, integrity of signing, and the attestation guarantee: no.** I found no path to enclave memory disclosure, key extraction, or code execution.

The Signal SGX chain needed three ingredients: a host primitive that gives fine-grained control over enclave execution (the page-fault channel), enclave state whose lifetime the host can manipulate, and a memory-safety bug reachable from host input. Mapping each to this system:

- **The host primitive is much weaker here.** Nitro gives the parent no page-fault channel, no single-stepping, and no memory mapping. What it gives is start, stop, restart, CPU and memory sizing, and full control of the vsock byte stream. That is enough for lifecycle games and concurrency games, not for instruction-level control.
- **There is almost no enclave state to manipulate.** This is the decisive point. The enclave holds no per-client session, no handle table, no object registry, and no cross-request mutable state except one `SharedArrayBuffer` counter guarded by `Atomics.add`. The "create object, begin operation, race a second operation, make the first reference stale, resume it" sequence has nothing to operate on — step 1 has no object to create. Every request carries its own state and is torn down with the response.
- **Memory-safety bugs are largely out of reach.** The enclave is TypeScript on Node. The two native surfaces are the `secp256k1` addon, which is behind a length-validating wrapper (P-1), and the barretenberg WASM, which is sandboxed and, in direct mode, cannot be corrupted by interleaved requests (P-2). The Rust attestation helper has no `unsafe`, runs once at boot, and takes a fixed 32-byte input from the enclave itself, not from the host.

So the equivalent capability set does not compose into the Signal outcome. That result is structural, not lucky, and the two decisions that produced it — no `init` RPC, and no per-request session state — are worth defending in review.

**With that said, the honest answer has qualifications:**

1. **H-1 is the same *class* of bug the Signal chain relied on** — attacker-controlled input reaching a routine that then fails to enforce the property it exists to enforce. It is un-exploitable today only because of a numeric invariant in `@aztec/blob-lib` that the enclave never checks. Had blocks contributed zero blob fields, this report would have led with remote theft of L1 funds.
2. **The attacker does get real capabilities**: complete availability control, transaction-shape metadata for every private transaction (M-2), and fleet-wide disruption from any single compromised host (M-3).
3. **The attacker gets an unlimited private oracle**, by running clones of the exact image (section 6). For finding the next H-1, that matters.
4. **The trust model has two gaps that are not about the enclave binary at all**: PCR0 is not reproducible from source (H-3), so "the measurement corresponds to this code" rests on trusting the builder rather than on verification; and there is no revocation and no usable freeze (H-2), so a finding like H-1 could not be responded to on chain.

---

## 10. Recommended fixes, in priority order

| Priority | Fix | Where |
|---|---|---|
| 1 | Bound `cacheSize` to `[0, 3]`, force `squeezeMode: false`, bound `numAbsorbedFields` **and** assert the same invariants at use time — the schema bound alone is not sufficient. Not urgent (H-1 is not exploitable today) but cheap and validated. Ready to apply: `security-audit/repro/h1_fix.patch` | `oxide-lib/src/types.ts:144-161`, `tee-enclave/src/verify_and_decode_tx_effects.ts:95-121` |
| 2 | Keep a freeze-only owner (timelock or multisig), or add revocation; fix the `approveTeePcr0` comment either way | `OxidePortal.sol:145-151,369-380`, `scripts/src/deploy/register_enclave.ts:85-90` |
| 3 | Pin apt versions and verify the CRS downloads by SHA-256; add a CI job that rebuilds a published commit and asserts its recorded PCR0 | `enclave/Dockerfile`, `enclave/test/reproduce.sh` |
| 4 | Random per-response nonce prepended to the response ciphertext | `oxide-lib/src/encryption.ts:139-153` |
| 5 | Pad requests and responses to size buckets; require TLS at the edge | `oxide-lib/src/encryption.ts`, `infra/modules/tee-fleet` |
| 6 | Scope the Cloud Map IAM statement to the version's service; drop `RegisterInstance` from the host role | `infra/modules/tee-fleet/main.tf:497-520` |
| 7 | Idle timeout and connection cap on the enclave RPC server; global in-flight byte budget | `tee-enclave/src/rpc.ts:107-146` |
| 8 | `Object.hasOwn` instead of `in`; `default: throw` in the dispatch switch | `oxide-lib/src/codec.ts:92`, `tee-enclave/src/rpc.ts:80-97` |
| 9 | Assert sibling-path length equals tree height inside `verifyMembership` | `oxide-lib/src/membership.ts:41-52` |
| 10 | Fail closed at boot if `SEED` is set; consider bypassing the `RandomnessSingleton` for key generation | `tee-enclave/src/start.ts` |
| 11 | Bound `schemas.BigInt` amounts, tips, and indices; reject split-field halves `>= 2^128` | `oxide-lib/src/types.ts` |
| 12 | On-curve and non-identity check on `fbpkM` | `oxide-lib/src/refund_auth.ts:61-78` |
| 13 | Delete `verifyNitroAttestation` / `verifyTeeAttestation`, or make PCR0 mandatory and `now` caller-supplied | `oxide-lib/src/attestation/` |
| 14 | Entropy-pool assertion at boot | `enclave/start.sh` |
| 15 | Add the Byzantine-parent suite and the two fuzzers from section 8 | `tee-enclave/src/` |

---

## 11. What I could not determine

Stated explicitly, with the experiment each one needs.

1. **Whether M-1 is exploitable in practice.** Needs a test that drives an enclave to within one signature of its budget, then replays one captured request twice concurrently across two workers, and checks whether two ciphertexts under the same exported key and zero nonce are observed. If yes, M-1 is High.
2. ~~**Whether the Noir refund circuits share H-1's sponge weakness.**~~ **Answered: they do not.** No reference to a sponge, blob data or tx effects exists in `frozen_notes_refund`, `frozen_deposit_refund`, `unprocessed_deposit_refund` or `refund_lib`. `frozen_notes_refund/src/main.nr:93-105` proves note existence by note-hash-tree membership, nullifier non-membership, and the owner's `fbsk_m` signature. The second L1 gate is structurally independent of blob decoding and cannot fail the same way.
3. **Whether any Aztec block can contribute zero fields to the checkpoint blob sponge.** This is the single invariant holding H-1 back, and it now has a measurement rather than a reading: an empty block still emits 6 block-end fields, and no two consecutive honest blocks share a `spongeBlobHash` (PoC §4). What stays unconfirmed is whether the protocol circuits guarantee that for every future block shape. A protocol-side assertion would turn the invariant into something the enclave can rely on rather than inherit.
4. **Whether `nitro-cli run-enclave` can inject anything into the enclave environment on the pinned CLI version.** I reasoned from the documented interface and the systemd unit, which passes only `--eif-path`, `--cpu-count`, `--memory`, `--enclave-cid`. A direct test on Nitro hardware — set `SEED` in the parent environment and check whether it appears in the enclave — would close L-3 completely.
5. **Whether the Solidity CBOR decoder resolves duplicate map keys the same way the TypeScript one does.** Needs the differential fuzzer in section 8. Not currently security-relevant because L1 is authoritative for both PCR0 and `user_data`, but it should not stay unverified.
6. **The real memory ceiling for M-4.** Needs a load test against a production-sized enclave to find how many concurrent max-size frames it survives, which determines whether the router's per-IP budget is actually a sufficient bound.
