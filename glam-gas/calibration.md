# Calibration: local anvil against real Sepolia

Sepolia activated Amsterdam (Glamsterdam) at block 11,856,337 (2026-10-06 13:53:36 UTC). The last Osaka block is 11,856,336.

## 1. Which anvil prices Amsterdam

| Binary | Mode | `--hardfork amsterdam` result |
|---|---|---|
| anvil 1.4.1 (Aztec 5.2.0 / 5.3.0 toolchains, `cf774604`) | any | panics: "unimplemented Amsterdam" (from the brief, not retested) |
| anvil 1.8.5 (`51a52c59`, official release) | normal | starts, adds Amsterdam block fields, but **charges Osaka gas** |
| anvil 1.8.5-nightly (`4f54572b`, 2026-10-06) | normal | same: Osaka gas |
| anvil 1.8.5 and nightly | fork mode (`--fork-url`) | **charges Amsterdam gas** |

Cause: in normal mode, anvil sets `cfg.spec` but keeps the default gas params (`crates/anvil/src/config.rs:1460`, Foundry `0bfd04d2`). Fork mode calls `set_spec_and_mainnet_gas_params` (`config.rs:2132`). Forge uses the right params (`forge test --evm-version amsterdam` prices Amsterdam).

Consequence: an Amsterdam number from a plain `anvil --hardfork amsterdam` run is an Osaka number. Check how Amin's 2.4x was measured before you use it.

The harness (`bin/anvil`) starts a hidden base anvil and runs anvil 1.8.5 in fork mode against it. Osaka runs use the same shim and binary.

## 2. Probe: exact gas on Sepolia and anvil

`probe/src/GasProbe.sol` creates N new slots (`grow`), rewrites M existing slots (`reset`), clears slots (`clear`), sends value to a new account (`pay`), and deploys code of a given size (`Blob`).

Sepolia numbers are the exact minimum gas limit. `estimate_probe.py` finds it by bisection with `eth_call` and state overrides, on a public RPC. It sends no transactions and uses no keys. Geth's `eth_estimateGas` alone is up to 1.5% high, so the probe does not use it as the result. Anvil columns are the same bisection, and the receipt `gasUsed` of the same tx.

Pre-fork Sepolia uses block 11,856,336 (Tenderly public gateway). Post-fork uses `latest` (publicnode).

| probe (v1) | Sepolia pre-fork | anvil Osaka | anvil Osaka receipt | Sepolia post-fork | anvil Amsterdam | anvil Amsterdam receipt |
|---|---:|---:|---:|---:|---:|---:|
| deploy_GasProbe | 165,619 | 165,619 | 165,619 | 1,011,921 | 1,011,921 | 1,011,921 |
| blob_0 | 54,398 | 54,398 | 54,398 | 208,998 | 208,998 | 208,998 |
| blob_1024 | 259,293 | 259,293 | 259,293 | 1,776,005 | 1,776,005 | 1,776,005 |
| blob_8192 | 1,693,691 | 1,693,691 | 1,693,691 | 12,745,187 | 12,745,187 | 12,745,187 |
| noop | 21,227 | 21,227 | 21,227 | 15,256 | 15,256 | 15,256 |
| grow_0 | 21,890 | 21,890 | 21,890 | 19,352 | 19,352 | 19,352 |
| grow_1 | 44,013 | 44,013 | 44,013 | 125,933 | 125,933 | 125,933 |
| grow_10 | 244,740 | 244,740 | 244,740 | 1,117,940 | 1,117,940 | 1,117,940 |
| grow_50 | 1,136,872 | 1,136,872 | 1,136,872 | 5,526,872 | 5,526,872 | 5,526,872 |
| reset_0 | 21,860 | 21,860 | 21,860 | 19,352 | 19,352 | 19,352 |
| reset_1 | 26,991 | 26,991 | 26,991 | 28,191 | 28,191 | 28,191 |
| reset_10 | 75,222 | 75,222 | 75,222 | 141,222 | 141,222 | 141,222 |
| reset_50 | 289,582 | 289,582 | 289,582 | 643,582 | 643,582 | 643,582 |

| probe (v2) | Sepolia pre-fork | anvil Osaka | anvil Osaka receipt | Sepolia post-fork | anvil Amsterdam | anvil Amsterdam receipt |
|---|---:|---:|---:|---:|---:|---:|
| deploy_GasProbe | 226,176 | 226,176 | 226,176 | 1,444,926 | 1,444,926 | 1,444,926 |
| blob_0 | 54,398 | 54,398 | 54,398 | 208,998 | 208,998 | 208,998 |
| blob_1024 | - | 259,293 | 259,293 | 1,776,005 | 1,776,005 | 1,776,005 |
| blob_8192 | - | 1,693,691 | 1,693,691 | 12,745,187 | 12,745,187 | 12,745,187 |
| noop | - | 21,225 | 21,225 | 15,256 | 15,256 | 15,256 |
| grow_0 | - | 21,890 | 21,890 | 19,352 | 19,352 | 19,352 |
| grow_1 | - | 44,013 | 44,013 | 125,933 | 125,933 | 125,933 |
| grow_10 | - | 244,740 | 244,740 | 1,117,940 | 1,117,940 | 1,117,940 |
| grow_50 | - | 1,136,872 | 1,136,872 | 5,526,872 | 5,526,872 | 5,526,872 |
| reset_0 | - | 21,860 | 21,860 | 19,352 | 19,352 | 19,352 |
| reset_1 | - | 27,036 | 27,036 | 28,236 | 28,236 | 28,236 |
| reset_10 | - | 75,267 | 75,267 | 141,267 | 141,267 | 141,267 |
| reset_50 | - | 289,627 | 289,627 | 643,627 | 643,627 | 643,627 |
| clear_10 | - | 73,662 | 58,930 | 138,662 | 138,662 | 110,930 |
| pay_new | - | 58,130 | 55,877 | 219,430 | 219,430 | 217,177 |
| noop_4096_nonzero | - | 185,000 | 185,000 | 277,400 | 277,400 | 277,400 |
| noop_4096_zero | - | 62,120 | 62,120 | 277,400 | 277,400 | 277,400 |
| grow_50_cd4096_nonzero | - | 1,202,396 | 1,202,396 | 5,592,396 | 5,592,396 | 5,592,396 |
| grow_50_cd4096_zero | - | 1,153,232 | 1,153,232 | 5,543,232 | 5,543,232 | 5,543,232 |
| clear_1 | - | - | 22,035 | - | - | 22,348 |
| pay_existing | - | - | 30,877 | - | - | 33,577 |
| transfer_new | - | - | 21,000 | - | - | 21,000 |
| transfer_existing | - | - | 21,000 | - | - | 21,000 |

Result: **every probe matches exactly** on both rule sets (min gas limit = `gasUsed` except where a refund applies: `clear`, `pay`). Anvil 1.8.5 in fork mode reproduces Sepolia gas to the unit.

Also: pinned anvil 1.4.1 (`--hardfork osaka`, normal mode) gives the same receipt gas as anvil 1.8.5 fork-mode Osaka on all 15 v1 probe txs (`results/calibration/receipts_pinned_anvil.jsonl`). The binary change does not move Osaka numbers.

## 3. Unit costs (Amsterdam minus Osaka)

From the receipts above:

| Item | Osaka | Amsterdam | Delta |
|---|---:|---:|---:|
| New slot (zero to non-zero, in a loop) | 22,303 | 110,223 | +87,920 |
| Rewrite of an existing non-zero slot | 5,359 | 12,559 | +7,200 |
| Deployed code byte | 200 | 1,530 | +1,330 |
| Tx base (call with execution, floor not binding) | | | -6,000 |
| Contract creation (account + CREATE, without code bytes) | | | +160,600 |
| Value transfer to a new account inside a call | | | +167,300 |
| Slot clear (non-zero to zero), 10 slots | | | +5,800 each (refund cap makes this non-linear) |
| Plain ETH transfer | 21,000 | 21,000 | 0 |
| Calldata, standard cost | 16 / non-zero byte | 16 / non-zero byte | 0 |
| Calldata floor (EIP-7623 style) | 21,000 + 40 / non-zero byte | 15,000 + 64 / byte, any byte | binds only for calldata-heavy, execution-light txs |

The new-slot and rewrite deltas equal the brief (EIP-8037: 22,100 to 110,020; EIP-8038: 2,900 to 10,100).

## 4. Real Oxide and Aztec receipts on Sepolia

Oxide's dev relayer sent no txs after the fork. The staging relayer (`0x372c…2aec`) and the canonical Aztec rollup `0x8c2f…bD9` did. `sepolia_receipts.py` pulls their public history from Blockscout.

Each tx below was replayed on a local anvil 1.8.5 fork of Sepolia, from the state just before it, under both rule sets (`replay_sepolia.py`). Nothing was sent to Sepolia.

Checks:
- Every tx sent before the fork replays on Osaka with exactly its real `gasUsed`.
- Every tx sent after the fork replays on Amsterdam with exactly its real `gasUsed`.
- With the original gas limit, every pre-fork Oxide sweep and withdrawal reverts on Amsterdam: the relayer's limits were sized for Osaka. With a 30M limit, they show their Amsterdam cost.
- The two pre-fork registration sweeps (790k, 863k) revert on Amsterdam even with 30M. This matches the R1 install failure in `constants.md`.
- A few small post-fork txs revert when replayed on Osaka. Their inner operation is not decoded; they do not affect any result.

| tx | operation | sent | real gasUsed | replay Osaka | replay Amsterdam | gas limit | Amsterdam/Osaka |
|---|---|---|---:|---:|---:|---|---:|
| 0x011187aa | none | after fork | 981,294 | 344,143 | 981,294 | original | 2.85x |
| 0x0ede48a9 | OxidePortal.withdraw | before fork | 223,686 | 223,686 | 162,148 (reverted) | original | - |
| 0x101784b7 | DepositSubsidy.sweepForSubsidy + SIPAFactory.deploySIPA | before fork | 789,929 | - | 272,884 (reverted) | original | - |
| 0x1c1de2bc | DepositSubsidy.sweepForSubsidy + SIPAFactory.deploySIPA | before fork | 308,618 | 308,618 | 169,901 (reverted) | original | - |
| 0x1ebc459a | DepositSubsidy.sweepForSubsidy + SIPAFactory.deploySIPA | before fork | 297,950 | 297,950 | 180,394 (reverted) | original | - |
| 0x3c67ea16 | none | after fork | 903,238 | - | 903,238 | original | - |
| 0x4c56a63b | none | after fork | 41,169 | - | 41,169 | original | - |
| 0x6843e87b | none | after fork | 47,222 | 47,990 (reverted) | 47,222 | original | - |
| 0x7e2d4308 | none | before fork | 46,357 | 46,357 | 246,917 (reverted) | original | - |
| 0x8370b93e | DepositSubsidy.deployAndSweepForSubsidy | before fork | 293,224 | 293,224 | 145,369 (reverted) | original | - |
| 0x870baa62 | none | after fork | 41,169 | - | 41,169 | original | - |
| 0x895796d8 | OxidePortal.withdraw | before fork | 223,590 | 223,590 | 162,924 (reverted) | original | - |
| 0x8b792930 | none | after fork | 41,169 | 46,369 | 41,169 | original | 0.89x |
| 0x8ef0db97 | none | before fork | 46,357 | 46,357 | 41,157 | original | 0.89x |
| 0x9b7ea3a1 | OxidePortal.withdraw | after fork | 531,387 | 240,727 | 531,387 | original | 2.21x |
| 0xa2a42583 | none | after fork | 47,222 | - | 47,222 | original | - |
| 0xc304daf0 | none | after fork | 47,222 | 47,990 (reverted) | 47,222 | original | - |
| 0xf764463e | DepositSubsidy.deployAndSweepForSubsidy | before fork | 862,674 | 862,674 | 155,424 (reverted) | original | - |
| 0xfb27c27e | none | before fork | 46,357 | 46,357 | - | original | - |
| 0x0ede48a9 | OxidePortal.withdraw | before fork | 223,686 | 223,686 | 433,526 | 30M | 1.94x |
| 0x101784b7 | DepositSubsidy.sweepForSubsidy + SIPAFactory.deploySIPA | before fork | 789,929 | 789,929 | 378,259 (reverted) | 30M | - |
| 0x1c1de2bc | DepositSubsidy.sweepForSubsidy + SIPAFactory.deploySIPA | before fork | 308,618 | 308,618 | 1,008,288 | 30M | 3.27x |
| 0x1ebc459a | DepositSubsidy.sweepForSubsidy + SIPAFactory.deploySIPA | before fork | 297,950 | 297,950 | 910,000 | 30M | 3.05x |
| 0x315a8c9c | rollup.submitEpochRootProof:cp=23:from=0x8FE5B4 | after fork | 2,241,400 | 1,841,020 | 2,241,400 | 30M | 1.22x |
| 0x41f9c27f | rollup.submitEpochRootProof:cp=32:from=0xF58c81 | before fork | 1,448,359 | 1,448,359 | 1,546,479 | 30M | 1.07x |
| 0x47665d5a | rollup.submitEpochRootProof:cp=32:from=0x8FE5B4 | before fork | 1,968,270 | 1,968,270 | 2,353,250 | 30M | 1.20x |
| 0x47c4e071 | rollup.submitEpochRootProof:cp=32:from=0x8FE5B4 | after fork | 2,510,996 | 2,022,196 | 2,510,996 | 30M | 1.24x |
| 0x4c2c2fbe | rollup.submitEpochRootProof:cp=18:from=0x460e70 | after fork | 2,112,219 | 1,727,239 | 2,112,219 | 30M | 1.22x |
| 0x7e2d4308 | none | before fork | 46,357 | 46,357 | 981,282 | 30M | 21.17x |
| 0x8370b93e | DepositSubsidy.deployAndSweepForSubsidy | before fork | 293,224 | 293,224 | 904,974 | 30M | 3.09x |
| 0x895796d8 | OxidePortal.withdraw | before fork | 223,590 | 223,590 | 433,430 | 30M | 1.94x |
| 0x8ef0db97 | none | before fork | 46,357 | 46,357 | 41,157 | 30M | 0.89x |
| 0x90368107 | OxidePortal.withdraw | before fork | 225,375 | - | 435,215 | 30M | - |
| 0xe88d01f1 | rollup.submitEpochRootProof:cp=32:from=0xF58c81 | after fork | 1,546,490 | 1,448,370 | 1,546,490 | 30M | 1.07x |
| 0xf30c5053 | rollup.submitEpochRootProof:cp=32:from=0x8FE5B4 | after fork | 2,353,166 | 1,968,186 | 2,353,166 | 30M | 1.20x |
| 0xf764463e | DepositSubsidy.deployAndSweepForSubsidy | before fork | 862,674 | 862,674 | 415,142 (reverted) | 30M | - |
| 0xfb27c27e | none | before fork | 46,357 | 46,357 | - | 30M | - |

Operation names come from selectors in the calldata ("none" means the executor call did not contain a known inner selector).

Amin's 2.4x versus Alex's +14%: Alex compared a 32-checkpoint proof before the fork (1,968,270) with a 23-checkpoint proof after it (2,241,400). For the same tx, Amsterdam costs 1.20x to 1.24x for the first submitter and 1.07x for later submitters. A plain `anvil --hardfork amsterdam` run cannot produce 2.4x (it charges Osaka gas), so Amin's number likely came from a different setup or a different operation (state-heavy txs such as withdrawals show 1.9x to 2.8x).

## 5. Formula residuals

See `grid.md`, section "Formula residuals".
