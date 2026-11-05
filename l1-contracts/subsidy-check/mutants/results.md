The subsidy check catches all 38 mutants with each of 3 fuzz seeds. Each mutant fails at least one fixed test, so the result does not depend on the seed. A count is the number of tests that fail, apart from the known gaps' tests.

| # | Mutant | Result | Fixed tests that fail | Fuzz tests that fail, by seed |
| ---: | --- | --- | ---: | ---: |
| 1 | drop min(profit, fee) | caught | 17 | 2/2/2 |
| 2 | the fee < profit boundary: cap the profit at fee + 1 wei | caught | 8 | 2/2/2 |
| 3 | refund cap gross/5 -> gross/6 | caught | 18 | 4/3/3 |
| 4 | refund cap gross/5 -> gross/4 | caught | 8 | 2/2/2 |
| 5 | RESTORED_ZERO_SLOT_REFUND 19,900 -> 19,000 | caught | 24 | 3/3/3 |
| 6 | CLEARED_SLOT_REFUND 4,800 -> 5,000 | caught | 11 | 2/2/2 |
| 7 | round the token amount up | caught | 26 | 3/3/3 |
| 8 | two-step rounding: floor the token price to 1e9 first | caught | 12 | 5/5/5 |
| 9 | price tx.gasprice without the base fee + 0.1 gwei cap | caught | 2 | 2/2/2 |
| 10 | remove the ceiling min in _pricedGas | caught | 7 | 1/1/1 |
| 11 | remove the cap min | caught | 8 | 2/2/2 |
| 12 | remove the pot min | caught | 34 | 2/2/2 |
| 13 | off-by-one in the margin: targetPayout - fee - 1 | caught | 62 | 3/5/5 |
| 14 | flip the fresh-balance condition | caught | 56 | 4/4/4 |
| 15 | an unknown token gets a ceiling | caught | 1 | 1/1/1 |
| 16 | drop the ceiling-0 return | caught | 3 | 1/1/1 |
| 17 | _openMeter drops the relayer check | caught | 1 | 1/1/1 |
| 18 | withdrawal <= -> < at the start price | caught | 1 | 0/0/0 |
| 19 | the withdrawal pays the whole price, not the price above the start | caught | 12 | 2/2/2 |
| 20 | remove the withdrawal cap min | caught | 7 | 2/2/2 |
| 21 | remove the migration cap min | caught | 2 | 2/2/2 |
| 22 | remove the migration freeze check | caught | 3 | 0/0/0 |
| 23 | migration drops _tokenPerEth == 0: a stale feed pays the profit | caught | 4 | 2/2/2 |
| 24 | the gas cost floors to whole gwei first | caught | 28 | 5/5/5 |
| 25 | the pot clamp pays 0 when pot <= quote | caught | 4 | 1/2/4 |
| 26 | the tip is dropped at the cap | caught | 20 | 2/6/2 |
| 27 | the capped profit is fee - 1 when fee <= profit | caught | 44 | 3/6/6 |
| 28 | a narrowing cast of gas * price to uint64 | caught | 5 | 5/5/5 |
| 29 | the gas cost divides by 1e18 before it multiplies by the gas price | caught | 36 | 5/5/5 |
| 30 | a uint128 cast of the target payout | caught | 6 | 1/1/1 |
| 31 | a relayer that holds 1 token-wei counts as fresh | caught | 44 | 4/4/4 |
| 32 | the meter flips the empty state of the executor | caught | 35 | 1/1/1 |
| 33 | the deploy allowance replaces the route ceiling | caught | 21 | 0/0/0 |
| 34 | a frozen deposits refund gets the frozen notes model | caught | 2 | 0/0/0 |
| 35 | the withdrawal ignores TOKEN_DECIMALS | caught | 1 | 1/1/1 |
| 36 | a feed exactly MAX_PRICE_AGE old is stale | caught | 1 | 0/0/0 |
| 37 | a migration of exactly minMigratedAmount gets no subsidy | caught | 1 | 0/0/0 |
| 38 | a relayer context counts as a recorded migration | caught | 2 | 0/0/0 |
