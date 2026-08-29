# Security audit: malicious-host attacks on the oxide TEE boundary

`2026-08-tee-host-threat-model.md` is the report.

The threat model is the one behind the 2026 Signal SGX contact-discovery vulnerabilities: the enclave image is trusted and its PCR0 is verified correctly, but the parent instance is fully attacker-controlled, and the attacker can also launch clones of the same image. No hardware or microarchitectural side channel is assumed.

## repro/ — finding H-1

H-1 is confirmed. These three files carry the proof, the guard, and the fix.

| File | What it is |
|---|---|
| `h1_sponge_bypass.mjs` | Runnable PoC against the built enclave. Exit 0 = the bypass reproduced, exit 1 = the fix has landed. |
| `h1_regression.test.ts` | Regression test. Move to `yarn-project/tee-enclave/src/` together with the fix — without the fix, 4 of its 7 assertions fail. |
| `h1_fix.patch` | The validated two-part fix: a schema bound plus a use-time assertion. |

Run the PoC:

```sh
cd yarn-project
yarn workspaces focus @oxide/tee-enclave @oxide/oxide-lib
yarn workspace @oxide/oxide-lib run build
yarn workspace @oxide/tee-enclave run build
cd .. && node security-audit/repro/h1_sponge_bypass.mjs
```

Apply and verify the fix:

```sh
git apply security-audit/repro/h1_fix.patch
cp security-audit/repro/h1_regression.test.ts yarn-project/tee-enclave/src/sponge_forgery.test.ts
cd yarn-project
yarn workspace @oxide/oxide-lib run build
yarn workspace @oxide/tee-enclave run test    # 42 pass, including the 7 new ones
cd .. && node security-audit/repro/h1_sponge_bypass.mjs   # now exits 1
```
