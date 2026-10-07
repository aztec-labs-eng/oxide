## Epoch proof gas model against real Sepolia proofs

The e2e rollup uses a mock verifier, so the e2e proof rows understate the real cost. Real proofs on Sepolia (canonical rollup `0x8c2f…bD9` of registry `0xa0bf…ba`) were replayed on a local fork under both rule sets (`replay_sepolia.py`, `results/sepolia/replays_gas30m.jsonl`). Each pair is the same tx on the same state. These txs go straight to the rollup, without `FirstProverProofSubmitter` (FPPS).

| tx | checkpoints | submitter | Osaka | Amsterdam | Amsterdam/Osaka |
|---|---:|---|---:|---:|---:|
| 0x4c2c2fbe | 18 | first | 1,727,239 | 2,112,219 | 1.22x |
| 0x315a8c9c | 23 | first | 1,841,020 | 2,241,400 | 1.22x |
| 0x47665d5a | 32 | first | 1,968,270 | 2,353,250 | 1.20x |
| 0xf30c5053 | 32 | first | 1,968,186 | 2,353,166 | 1.20x |
| 0x47c4e071 | 32 | first | 2,022,196 | 2,510,996 | 1.24x |
| 0x41f9c27f | 32 | later | 1,448,359 | 1,546,479 | 1.07x |
| 0xe88d01f1 | 32 | later | 1,448,370 | 1,546,490 | 1.07x |

Fit for the first submitter: Osaka about 1.42M + 17k per checkpoint. Amsterdam about 1.80M + 17k per checkpoint. Glamsterdam adds about 385k to the fixed part and nothing per checkpoint.

FPPS adds its own cost around the rollup call. In e2e (24 checkpoints) the FPPS wrapper, intrinsic gas and calldata cost 207,178 on Osaka and 290,698 on Amsterdam: about +84k.

Estimate for an Oxide proof through FPPS, against `ROLLUP__SUBMIT_EPOCH_PROOF_GAS_MODEL = 1,500,000 + 37,000 x checkpoints` (main only). The FPPS wrapper costs about 65k on Osaka (earlier forge probe, from the brief). On Amsterdam the e2e receipt difference outside the rollup call is +84k, and the tx base is 6k lower, so the wrapper costs about 155k. Estimate = real direct-to-rollup receipt + wrapper.

| checkpoints | model | Osaka estimate | headroom | Amsterdam estimate | headroom | verdict on Amsterdam |
|---:|---:|---:|---:|---:|---:|---|
| 18 | 2,166,000 | 1,792,000 | +21% | 2,267,000 | -4% | broken |
| 23 | 2,351,000 | 1,906,000 | +23% | 2,396,000 | -2% | broken |
| 32 | 2,684,000 | 2,033,000 to 2,087,000 | +29% to +32% | 2,508,000 to 2,666,000 | +1% to +7% | tight |

These are estimates, not receipts. The fixed part grows by about 385k + 90k, so the model's base (1.5M) is now too low and its per-checkpoint slope (37k) is about twice the measured 17k. On `next`, #1023 and #1081, the old 640k constant is still in use; it is far below every real proof on both rule sets.

## R1 install limits (RegistrationController)

`R1_INSTALL_VERIFICATION_GAS = 50,000`, `R1_INSTALL_CALL_GAS_BASE = 85,000`, `R1_INSTALL_CALL_GAS_PER_WORD = 30,000`. They set the UserOp limits for the R1 install inside a registration sweep.

- Amsterdam e2e: every relayer simulation of a registration fails with `AA26 over verificationGasLimit` (327 times in one suite run, logged by the proxy). The relayer defers the operation without end. No registration with an R1 install can settle.
- Amsterdam e2e (`account.test.ts`, test-owned limits of 150k verification / 300k call): `addAuthKey` runs out of gas at 282,196 frame gas. On Osaka the same call uses 71,087. So the call limit (85k + 30k per word) also breaks, not only the verification limit.
- Real Sepolia: the two registration sweeps replayed on Amsterdam revert even with a 30M tx gas limit.

FORGE_R1

Verdict: broken.

## Client UserOp defaults (`buildUserOp`, `@oxide/l1-contracts` `entrypoint.ts`)

Defaults: verification 150,000 (300,000 with `initCode`), call 300,000. The ops scripts use them (`register_name`, `upgrade_account`, `fund_l2_account`, deploy). On Amsterdam, `account.test.ts` and `sipa_recovery.test.ts` fail with `AA26 over verificationGasLimit` and `AA13 initCode failed or OOG`. Verdict: broken.
