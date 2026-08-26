# Mainnet Protect job-race results

Fifteen two-account races on Ethereum through Flashbots Protect fast mode (`blockRange=5`). Both accounts submit the same N job ids in one burst. The first on-chain `runJob` wins. A revert cancels that account’s remaining private txs and resubmits open jobs at the L1 latest nonce with a fresh fee quote. Fee pad is 0% on both accounts.

Runs: 15. Jobs attempted: 181. Jobs completed: 181 (100%).

## Observer metrics (all jobs)

| metric | mean | median |
| --- | --- | --- |
| Time from first submit to job completion (s) | 131.6 | 98.4 |
| Time to first job in a run (s) | 15.2 | 11.8 |
| Time to last job in a run (s) | 257.4 | 254.0 |
| Blocks from submit head to job inclusion | 10.5 | 8.0 |
| Blocks from submit head to last job | 20.7 | 21.0 |
| Jobs included in one block | 1.2 | 1.2 |
| Completion-block span in a run (last − first) | 19.4 | 19.0 |

First-attempt wins: 73 (40%). Retry wins: 108 (60%).

Cancel-all events: 100 across 14 runs. Mean cancel-drop wait: 40.3s.
Protect `MaxFeePerGasTooLow` failures: 16. Reverts observed: 196.

## By job count

| bucket | runs | jobs done | complete | mean job time (s) | mean time to last (s) | mean blocks to last | mean jobs/block | retry wins |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 5–8 jobs | 4 | 26/26 | 100% | 33.6 | 59.1 | 5.3 | 1.3 | 8% |
| 9–12 jobs | 4 | 42/42 | 100% | 115.8 | 244.5 | 19.5 | 1.2 | 67% |
| 13–16 jobs | 4 | 58/58 | 100% | 153.5 | 374.1 | 30.0 | 1.1 | 67% |
| 17–20 jobs | 3 | 55/55 | 100% | 167.0 | 383.6 | 30.7 | 1.2 | 71% |

## Per run

| run | jobs | done | first (s) | last (s) | mean job (s) | blocks to last | jobs/block | retry wins | cancel-all | fee-too-low |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 5 | 5/5 | 10.8 | 44.5 | 31.1 | 4 | 1.3 | 0 | 1 | 0 |
| 2 | 6 | 6/6 | 6.0 | 52.1 | 32.7 | 5 | 1.2 | 0 | 0 | 0 |
| 3 | 7 | 7/7 | 6.6 | 57.5 | 28.7 | 5 | 1.4 | 0 | 2 | 0 |
| 4 | 8 | 8/8 | 6.7 | 82.2 | 40.2 | 7 | 1.3 | 2 | 3 | 0 |
| 5 | 9 | 9/9 | 28.1 | 216.9 | 108.6 | 18 | 1.1 | 7 | 4 | 16 |
| 6 | 10 | 10/10 | 22.7 | 247.2 | 90.6 | 19 | 1.1 | 4 | 8 | 0 |
| 7 | 11 | 11/11 | 16.0 | 324.6 | 149.1 | 26 | 1.1 | 9 | 10 | 0 |
| 8 | 12 | 12/12 | 24.7 | 189.1 | 111.9 | 15 | 1.5 | 8 | 5 | 0 |
| 9 | 13 | 13/13 | 25.9 | 355.8 | 170.8 | 28 | 1.0 | 10 | 6 | 0 |
| 10 | 14 | 14/14 | 18.4 | 530.5 | 209.1 | 41 | 1.1 | 9 | 18 | 0 |
| 11 | 15 | 15/15 | 19.2 | 254.0 | 98.2 | 21 | 1.3 | 9 | 4 | 0 |
| 12 | 16 | 16/16 | 10.2 | 356.0 | 142.4 | 30 | 1.1 | 11 | 6 | 0 |
| 13 | 17 | 17/17 | 10.4 | 502.6 | 216.3 | 42 | 1.1 | 13 | 14 | 0 |
| 14 | 18 | 18/18 | 11.1 | 278.2 | 103.2 | 22 | 1.5 | 12 | 9 | 0 |
| 15 | 20 | 20/20 | 11.8 | 369.9 | 182.6 | 28 | 1.2 | 14 | 10 | 0 |

Raw logs: `/tmp/mainnet-job-race-batch/runs/`.

## No-cancel batch-wait matrix

Six two-account runs used a fixed 0.001 gwei minimum priority fee. The probe sent a batch, waited until all transaction outcomes were terminal or the Protect window ended, revalidated `winnerOf`, and retried only unresolved jobs. It did not cancel or replace. Times below use the submit-head block timestamp and winning inclusion-block timestamps.

| blockRange | batch size | batches | rollover slots | mean job time (s) | time to last (s) | jobs/min |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | 10 | 9 | 32 | 152.4 | 348 | 1.72 |
| 4 | 10 | 4 | 16 | 114.0 | 180 | 3.33 |
| 5 | 10 | 3 | 8 | 87.6 | 156 | 3.85 |
| 4 | 15 | 8 | 45 | 184.8 | 384 | 2.34 |
| 5 | 15 | 7 | 54 | 264.8 | 408 | 2.21 |
| 5 | 20 | 4 | 32 | 144.6 | 240 | 5.00 |

`blockRange=3` caused repeated rollover. At `blockRange=5`, batch size 20 had the highest observed throughput, while batch size 10 had lower completion latency and fewer rollover slots. The batch-size 15 results show that one run per cell is noisy; repeat the size-20 result before selecting it as the default.

## Sustained-backlog decision

Four final runs used `blockRange=5`, 40 jobs, and a fixed 0.001 gwei minimum priority fee. Run order was batch size 10, 20, 20, 10 to reduce time-of-day bias. All 160 jobs completed, and no run reported `MaxFeePerGasTooLow`.

| batch size | runs | mean jobs/min | mean job time (s) | mean time to last (s) | mean batches | rollover slots/job |
| --- | --- | --- | --- | --- | --- | --- |
| 10 | 2 | 4.36 | 285.0 | 552 | 8.5 | 0.99 |
| 20 | 2 | 4.08 | 298.2 | 588 | 9.0 | 2.44 |

Batch size 20 did not reproduce its one-run 5.00 jobs/min result. It was 6% slower than batch size 10 and caused 2.5 times as many rollover slots per completed job. Use `blockRange=5` and `batchSize=10` for deposit batching v1.
