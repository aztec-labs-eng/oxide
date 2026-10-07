# Glamsterdam gas by user operation

Code point: `main` (`e68a0a42`). Source: e2e run 1 on a local chain that matches real Sepolia gas exactly (see `calibration.md`). Full grid: `grid.md`. Constants: `constants.md`.

Registration fails on Amsterdam with today's code (R1 install limits). Its Amsterdam numbers come from a measurement-only build with the three `R1_INSTALL_*` constants raised to 1,000,000 / 2,000,000 / 100,000 (`results/r1-patch.diff`, code point `r1`, 2 runs per rule set, all tests passed). Raising a limit does not change gas used, so these are the costs after any adequate fix.

## Summary

| User operation | Who pays | Osaka | Amsterdam | × | Subsidy coverage, Osaka → Amsterdam | Status on Amsterdam |
|---|---|---:|---:|---:|---|---|
| Registration via SIPA (fresh) | Relayer + `DepositSubsidy` | 788,821 | 3,056,419 *(with R1 limits raised)* | 3.9x | 89% → 26% | **Fails** today (R1 install limits) |
| Registration via SIPA (SIPA exists) | Relayer + `DepositSubsidy` | 668,352 | 2,299,764 *(with R1 limits raised)* | 3.4x | 89% → 32% | **Fails** today (R1 install limits) |
| Deposit via SIPA (first, deploys SIPA) | Relayer + `DepositSubsidy` | 310,848 | 1,083,638 | 3.5x | 76% → 25% | Works; subsidy capped |
| Metadata update via SIPA | Relayer + `DepositSubsidy` | 483,081 | 1,545,831 | 3.2x | 83% → 43% | Works; subsidy capped |
| Withdrawal (relayer) | Relayer + `WithdrawalSubsidy` | 231,243 | 587,735 | 2.5x | 55% → 22% | Works |
| Refund: frozen notes *(Maxim)* | Relayer + `WithdrawalSubsidy` | 2,384,118 | 2,556,378 | 1.07x | 99% → 92% | Works |
| Refund: frozen deposit *(Maxim)* | Relayer + `WithdrawalSubsidy` | 2,279,990 | 2,459,042 | 1.08x | 98% → 91% | Works |
| Refund: unprocessed deposit *(Maxim)* | Relayer + `WithdrawalSubsidy` | 2,340,231 | 2,519,707 | 1.08x | 97% → 90% | Works |
| Direct portal deposit | User | 130,523 | 411,651 | 3.2x | – | Works |
| Withdrawal (direct) | User | 193,297 | 548,477 | 2.8x | – | Works |
| 4337 account deploy | User or paymaster | 75,411 | 335,939 | 4.5x | – | Works |
| R1 key install (UserOp) | User or paymaster | 197,129 | ≈630k *(predicted)* | ≈3.2x | – | **Fails** at `buildUserOp` default limits |
| Name resolution (view) | Nobody | 4,085,314 | 4,081,715 | 1.0x | – | Works |

The two failures have one cause: fixed UserOp gas limits that were sized for Osaka. Where the subsidy is capped, it now covers roughly a quarter to a half of the gas.

## Detail

Sub-operations (indented with ↳) are inner calls, measured as frame gas. They do not sum to the parent tx.

- **State Δ:** new slots / warm rewrites / code bytes / contract creates, from the Osaka trace. Counted per whole tx, so "predicted" exists only for whole txs.
- **Predicted:** Osaka gas plus the priced state changes (new slot +87,920, rewrite +7,200, code byte +1,330, create +160,600, other new account +167,300, clear +5,800, tx base −6,000). It comes within about ±1% of the actual Amsterdam gas on every operation that runs on both rule sets.
- **Coverage:** subsidized gas ÷ tx gas. Sweep coverage leaves out the deployment-config `overheadGas` and the price terms (start price, priority cap). The sweep subsidy prices min(measured − min(60,000, measured / 5), cap).

### Relayer-submitted, with an Oxide subsidy

| Operation | Osaka | Predicted Amsterdam | Actual Amsterdam | × | State Δ | Subsidy rule | Subsidized gas O → A | Coverage O → A |
|---|---:|---:|---:|---:|---|---|---|---|
| **Registration via SIPA, fresh** (SIPA deploy + name + account + R1 key) | 788,821 | 3,046,476 | 3,056,419 *(R1 limits raised; fails today: `AA26`)* | 3.9x | 18 / 3 / 250 / 2 | cap 740k + 66k deploy | ≈699,900 → 806,000 (capped) | 89% → **26%** |
| ↳ `DepositSubsidy.deployAndSweepForSubsidy` (measured gas the subsidy prices) | 759,943 | | 3,029,657 | 4.0x | | | | |
| ↳ `SIPAFactory.deploySIPA` (clone) | 68,493 | | 462,219 | 6.7x | | | | |
| ↳ `RegistrationSIPA.sweep` | 642,045 | | 2,515,833 | 3.9x | | | | |
| ↳ ↳ `RegistrationController.register` (name + metadata + account + R1) | 416,763 | | 1,741,831 | 4.2x | | | | |
| ↳ ↳ ↳ `OxideAccount.validateUserOp` (account frame only) | 5,709 | | 5,909 | 1.0x | | | | |
| ↳ ↳ ↳ R1 validation phase incl. EntryPoint (limit 50,000; forge minimum) | 44,634 | | 133,654 | 3.0x | | | | |
| ↳ ↳ ↳ `OxideAccount.addAuthKey` (limit 85k + 30k/word) | 71,164 | | 335,024 | 4.7x | | | | |
| **Registration via SIPA, SIPA already deployed** | 668,352 | 2,293,121 | 2,299,764 *(R1 limits raised)* | 3.4x | 15 / 6 / 77 / 1 | cap 740k (no deploy allowance) | ≈596,600 → 740,000 (capped) | 89% → **32%** |
| ↳ `DepositSubsidy.deployAndSweepForSubsidy` | 656,574 | | 2,370,922 | 3.6x | | | | |
| ↳ `RegistrationSIPA.sweep` | 607,845 | | 2,319,993 | 3.8x | | | | |
| ↳ ↳ `RegistrationController.register` | 416,763 | | 1,741,831 | 4.2x | | | | |
| **Deposit via SIPA** (first deposit, deploys SIPA) | 310,848 | 1,081,818 | 1,083,638 | 3.5x | 4 / 4 / 173 / 1 | cap 202k + 66k | 234,800 → 268,000 (capped) | 76% → **25%** |
| ↳ `DepositSubsidy.deployAndSweepForSubsidy` | 293,500 | | 1,068,406 | 3.6x | | | | |
| ↳ `SIPAFactory.deploySIPA` | 68,493 | | 462,219 | 6.7x | | | | |
| ↳ `DepositSIPA.sweep` (→ portal deposit) | 166,261 | | 538,041 | 3.2x | | | | |
| **Metadata update via SIPA** (with deploy) | 483,081 | 1,539,411 | 1,545,831 | 3.2x | 7 / 7 / 173 / 1 | cap 600k + 66k | 399,368 → 666,000 (capped) | 83% → **43%** |
| ↳ `DepositSubsidy.deployAndSweepForSubsidy` | 459,368 | | 1,524,234 | 3.3x | | | | |
| ↳ `SIPAFactory.deploySIPA` | 68,493 | | 462,219 | 6.7x | | | | |
| ↳ `UpdateMetadataSIPA.sweep` | 341,734 | | 1,010,674 | 3.0x | | | | |
| **Withdrawal** (relayer, via executor) | 231,243 | 584,123 | 587,735 | 2.5x | 4 / 1 / 0 / 0 | fixed 127k | 127,000 → 127,000 | 55% → **22%** |
| ↳ `OxidePortal.withdraw` | 202,868 | | 554,548 | 2.7x | | | | |
| ↳ `WithdrawalSubsidy.paySubsidy` | 20,366 | | 20,766 | 1.0x | | | | |
| **Refund: frozen notes** *(Maxim)* | 2,384,118 | 2,559,758 | 2,556,378 | 1.07x | 2 / 0 / 0 / 0 | fixed 2.35M | 2.35M | 99% → 92% |
| **Refund: frozen deposit** *(Maxim)* | 2,279,990 | 2,457,030 | 2,459,042 | 1.08x | 2 / 1 / 0 / 0 | fixed 2.245M | 2.245M | 98% → 91% |
| **Refund: unprocessed deposit** *(Maxim)* | 2,340,231 | 2,517,271 | 2,519,707 | 1.08x | 2 / 1 / 0 / 0 | fixed 2.27M | 2.27M | 97% → 90% |

### User- or paymaster-paid, no Oxide subsidy

| Operation | Osaka | Predicted Amsterdam | Actual Amsterdam | × | State Δ |
|---|---:|---:|---:|---:|---|
| **Direct portal deposit** | 130,523 | 421,483 | 411,651 | 3.2x | 3 / 3 / 0 / 0 (+2 clears) |
| **Withdrawal, direct** (`OxidePortal.withdraw`) | 193,297 | 546,177 | 548,477 | 2.8x | 4 / 1 / 0 / 0 |
| **4337 account deploy** (factory clone) | 75,411 | 332,421 | 335,939 | 4.5x | 0 / 0 / 77 / 1 |
| **4337 account deploy + R1 install** (one UserOp, `initCode`) | 251,310 | 867,200 | fails (`AA13` / `AA26` at `buildUserOp` defaults) | ≈3.5x | 4 / 1 / 77 / 1 |
| **R1 key install** (UserOp, deployed account) | 197,129 | 630,729 | fails (`addAuthKey` out of gas at 300k call limit) | ≈3.2x | 5 / 0 / 0 / 0 |
| ↳ `OxideAccount.validateUserOp` | 36,425 | | – | | |
| ↳ `OxideAccount.addAuthKey` | 71,087 | | >282,196 (OOG) | >4x | |
| **Name resolution** (`resolveWithProof`, view, off-chain) | 4,085,314 | – | 4,081,715 | 1.0x | none |

### Operator operations (setup and proving), for context

| Operation | Osaka | Predicted Amsterdam | Actual Amsterdam | × | State Δ |
|---|---:|---:|---:|---:|---|
| **TEE registration** (5 txs per signer) | 43,909,875 total | | 45,735,443 total | 1.04x | |
| ↳ `verifyTeeCACert` | 13,094,767 | 13,616,287 | 13,633,501 | 1.04x | 6 / 0 / 0 / 0 |
| ↳ `verifyTeeClientCert` | 13,099,586 | 13,621,106 | 13,584,502 | 1.04x | 6 / 0 / 0 / 0 |
| ↳ `verifyTeeAttestationHash` | 5,268,502 | 5,526,262 | 5,526,786 | 1.05x | 3 / 0 / 0 / 0 |
| ↳ `verifyTeeAttestationSig` | 12,070,579 | 12,152,499 | 12,172,201 | 1.01x | 1 / 0 / 0 / 0 |
| ↳ `registerTee` | 376,441 | 817,241 | 818,453 | 2.2x | 5 / 1 / 0 / 0 |
| **Epoch proof** (via FPPS, 24 checkpoints, *mock verifier*) | 939,734 | 1,658,694 | 1,664,494 | 1.8x | 8 / 3 / 0 / 0 |
| ↳ real proof on Sepolia, same tx, first submitter (no FPPS) | 1.97–2.02M | | 2.35–2.51M | 1.20–1.24x | |
| **Prover tip claim** | 179,262 | 444,222 | 446,534 | 2.5x | 3 / 1 / 0 / 0 |
| ↳ `ProverSubsidy.paySubsidy` | 5,942 | | 5,942 | 1.0x | |

## Notes

- Registration: actual gas with raised R1 limits is within 0.33% of the prediction from the Osaka trace (fresh: 3,056,419 vs 3,046,476; SIPA deployed: 2,299,764 vs 2,293,121).
- The TEE verify rows use random test certificates, so Osaka and Amsterdam saw different inputs. Their ratios are approximate.
- The direct portal deposit pair is the same tx on both rule sets. A different test file gives 140,123 → 434,883 (3.1x).
- Fresh test chains create more new slots than a busy mainnet. "First" rows (first deposit, first registration) are the worst case.

## R1 install minimums (forge `R1InstallGas.t.sol`, forge 1.8.5)

The minimum UserOp limits for the R1 install inside `RegistrationController`, found by bisection. Pinned values are in `RegistrationController.sol:30-32` and `r1_install.ts:7-9`.

| quantity | Osaka minimum | Amsterdam minimum | pinned limit |
|---|---:|---:|---:|
| verification phase | 44,634 | 133,654 | 50,000 |
| `addAuthKey` base (empty metadata) | 72,447 | 340,495 | 85,000 |
| `addAuthKey` per metadata word | 25,346 | 125,839 | 30,000 |
| metadata 31 bytes | 92,954 | 450,420 | 115,000 |
| metadata 32 bytes | 115,504 | 562,285 | 145,000 |
| metadata 64 bytes | 138,319 | 674,416 | 175,000 |
| metadata 256 bytes | 275,213 | 1,347,202 | 355,000 |

On Amsterdam, every pinned value is 2.7x to 4x too low. Method: the test bisects with `handleOps` calls capped at 16,000,000 gas each and `--isolate`, so each call is its own tx below the 2^24 cap. The unmodified test gives the same numbers.
