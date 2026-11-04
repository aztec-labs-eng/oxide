# Subsidy proof check

This check proves, for the relayer subsidies it links, that the contract computes what its formula says, that the formula never pays more than the gas it prices (no farming), and up to which gas price a relayer stays profitable under the production config (liveness). CI runs it in the `subsidy proof check (l1-contracts)` job of `.github/workflows/ci-forge.yml`.

Linked today:

| Contract | Function | Formula |
| --- | --- | --- |
| `DepositSubsidy` | `_quoteSubsidy` | `depositQuote` |
| `DepositSubsidy` | `_pricedGas` | `depositPricedGas` |
| `PlainWithdrawalSubsidy` | `quoteSubsidy` | `withdrawalQuote` |

## What it proves

![The links from the contract's bytecode to the theorems: each is proved, except the Python translator, which is trusted and checked on samples](docs/proof-chain.png)

Each formula is written once, in `formulas/subsidies.py`. From that one definition:

1. `formulas/gen.py` writes the formula as Solidity (`test/generated/SubsidyFormulas.sol`). Halmos proves that the contract's bytecode gives the same result as that Solidity, and reverts on the same inputs (`test/Link.halmos.t.sol`). The inputs, `tx.gasprice` and `block.basefee` included, are symbolic over their full uint256 range, except where a link test states a narrower type: the config values of `depositQuote` are uint128, and `withdrawalQuote` reads its price from a feed stub with a uint40 answer and an 18-decimal token stub. The Solidity uses the same OpenZeppelin `Math` calls, in the same order, as the contract. This keeps the solver's work small.
2. `formulas/dsl.py` builds the same formula as z3 integer terms. `formulas/prove.py` proves the theorems on them: no farming for every config and input, liveness inside an envelope, and the liveness of each mainnet flow (below).
3. Gas is not proved. The gas bounds come from forge measurements, which forge tests pin, and e2e checks them on chain.

The Solidity and the z3 terms come from one table of operators in `dsl.py`. Halmos proves the rows of that table on the bytecode (`test/OperatorTable.halmos.t.sol`), including the two OpenZeppelin facts it rests on (`check_lemma_` in `test/Link.halmos.t.sol`). `test/SubsidyFormulaVectors.t.sol` also runs the Solidity on sampled inputs, at the comparison boundaries that z3 finds and at random, and compares each result with the z3 term.

Known gaps are checks that hold today. A fix that changes the behavior they state makes them fail, and the fix then updates them:

- `check_gap_depositPricesEveryTokenAtOneDollar` and the sUSDS result in `prove.py`: the deposit subsidy counts an sUSDS share as $1 (OX-2234).
- `check_gap_withdrawalPaysEverySubsidyInOneTransaction`: when a withdrawal of a transaction gets a subsidy, `paySubsidy` returns the same amount for the next withdrawal of the same transaction. The token stub moves no tokens, so the check is about the amounts that `paySubsidy` returns (OX-1709).

## Every subsidy is proved or exempt

`formulas/registry.py` lists each subsidy: proved, with its formulas, the Halmos checks and the `prove.py` results it needs, and its known gaps, or exempt, with the reason. A subsidy is a contract or library under `l1-contracts/src` that has a name that ends in `Subsidy` or inherits an interface named `I...Subsidy`, that reads the gas price (`tx.gasprice` or `block.basefee`, in Solidity or in assembly), that inherits a subsidy under any name or import alias, or that calls a library that is a subsidy.

The check fails when:

- a subsidy has no entry, or an entry names a contract that is not a subsidy;
- a proved entry names no formula or no theorem;
- a formula has no `check_link_` test that passes in the subsidy's own `<Subsidy>LinkHalmosTest`, or another Halmos check of the entry passes only in a test contract named after another subsidy;
- a theorem of the entry is not proved. An expected counterexample is valid only as a gap;
- a gap has no Linear issue, or its check did not give the result it pins.

`formulas/test_registry.py` tests these rules on small sources: a subclass with another name, an import alias, an assembly read, a library and its callers, and entries with missing evidence. Discovery reads source, so a reviewer must still ask for an entry when a free function reads the gas price, when a caller passes the price in as a parameter, or when another contract does the pricing through an external call.

To add a subsidy, or to change how one prices or pays:

1. Write its formula in `formulas/subsidies.py`, one step for each line of the contract, with the same `Math` calls in the same order. Add it to `FORMULAS` and run `python3 -I formulas/gen.py`.
2. Add a `check_link_<formula>` test to `<Subsidy>LinkHalmosTest` in `test/Link.halmos.t.sol` that calls the contract and the generated Solidity on the same symbolic inputs and compares the results and the reverts.
3. Add its theorems to `formulas/prove.py`: no farming, with a witness that the hypotheses hold. For a new flow or execution variant, add its gas row to `gas.json` and its pin to the fork test. `prove.py` generates its liveness check.
4. Add its entry to `formulas/registry.py`, with each known gap and its Linear issue.
5. Run `./check.sh`. A counterexample is the red test for the fix.

## Liveness of each mainnet flow

![Each mainnet flow is live up to its target: one corner check per flow, extended to every lower price by the domination theorem, from forge-pinned gas bounds](docs/flow-liveness.png)

`prove.py` proves this theorem, `liveness-dominates-lower-prices`, for every config:

> If a flow is live with a 1 token-wei margin at priced gas `coverGas - unpricedGas`, cover gas `coverGas`, a transaction gas price and an ETH price, then it is live for every transaction with cover gas at most `coverGas` and cover gas less priced gas at most `unpricedGas`, at every lower transaction gas price and ETH price, with any pot that holds the cap.

"Live" means that the quote does not revert and that the fee plus the subsidy reaches the payout that `OperationExecutor` requires. The theorem needs a transaction gas price at most the base fee plus `MAX_PRIORITY_FEE_WEI`, because the subsidy prices the gas only up to that price, but the executor charges the full `tx.gasprice`. Without the margin, rounding makes the theorem false.

So each flow needs one check at its target corner. A flow is one execution variant of one intent of one forwarding-table row, in an environment whose profile is on chain 1 (`formulas/flows.py`). Its fee is the row's sweep tip, and its config is the deposit policy of the row's bridge. Each flow must be live at its target gas price (5.1 gwei: a 5 gwei base fee plus the 0.1 gwei priority fee) at ETH $5,000, so it is live at every lower gas price and ETH price. The check fails when:

- a flow is not live at its target (`mainnet-flows-live-at-their-targets`). A flow that waits on a fix is a known gap in `flows.GAP_FLOWS`, with its Linear issue. The check expects it to fail, so the fix makes the check fail until its entry goes;
- a routed intent with a sweep gas ceiling above 0 has no gas row in `gas.json`, or the model does not cover it. The model covers deposits and registrations. An intent with a ceiling of 0 in the name-core seed gets no subsidy, so the check skips it;
- a routed row's bridge has a value that is not a number, such as a placeholder.

An environment with no forwarding table has no routes and adds no flow.

A USDC or USDT SIPA can hold DAI when its sweep runs: anyone can send DAI to it, and a depositor can fund it with DAI and a stablecoin. The sweep then deposits that DAI with the swapped DAI, and the subsidy prices less gas than the sweep uses, because its refund estimate expects an empty DAI balance. Each of these variants has a gas row (`idleDai`), measured with 1 wei of DAI in the SIPA, and each is a known gap (OX-2327).

`gas.json` has two upper bounds for each execution variant: `coverGas`, on the `gasToCover` that the relayer submits, and `unpricedGas`, on that gas less the gas that the subsidy prices. `test/fork/DepositSubsidy.gasRows.fork.t.sol` measures each variant on pinned mainnet state and fails when a bound is below its measurement, or more than 10% (cover) or 500 gas (unpriced) above it. Each row is measured in the costly state: a new inbox bucket, cold accounts, a relayer that holds none of the payout token, and the production fees of the seed row. The test also relays each variant from a relayer that holds the payout token, and fails when the subsidy prices more gas than that transaction uses. The bounds rest on these premises:

- The relayer's first gas limit, 3/2 of the gas used, succeeds, so the `gasToCover` that it submits is the simulated gas plus its calldata padding (768 gas).
- The fork transaction becomes the chain transaction by a calibrated offset (`forkToChainRelay`). The meter sees all of that difference, so the chain prices it, up to the subsidy's gas ceiling. Where the ceiling clips, the unpriced bound counts the clipped gas. Where the EIP-3529 refund cap can bind, it adds a fifth of the offset.
- The EIP-7623 calldata floor does not bind. The pin tests check this.
- An sUSDS share is worth at least $1. The subsidy values a share at $1 (a known gap), and the relayer at the share price, so a flow that is live at $1 a share is live at any share price.

The e2e rungs of `e2e_deposit_subsidy/sweeps` check the chain-checked rows against real receipts on the e2e chain: the `gasToCover` that the relayer submits is within `coverGas`, and the gas that the subsidy does not price is within `unpricedGas`. The deposit rows are checked at the target corner. The registration row is checked at a 5 gwei base fee and ETH $2,741, because its flow is not live at its target (OX-2320). There, the rung shows that the e2e registration is within the row's bounds and live. It does not show that the row is live: at its bounds, the row is live only up to 3.3 gwei at ETH $2,741. The e2e chain uses a mock token, not mainnet DAI, so these checks cover the gas of the executor, the subsidy, the SIPA and the portal, but not the gas of the token. The other rows are calibrated: their fork measurement and the premises are the evidence.

`formulas/limits.py` is a tool for config decisions. For each flow, it prints the highest gas price at which the flow is live, and the smallest `maxSubsidyPerOperation` and `targetRelayerProfit` that meet its target.

## The same theorems on solift

The check is moving to [solift](https://github.com/vezenovm/solift) (OX-2393), which extracts the model of each function from its source, so that nobody writes or regenerates a formula. During the switch both run. `subsidy_specs/` holds a solift spec for each linked function, with the theorems of `prove.py` under the same ids:

| Spec | Function | Theorems |
| --- | --- | --- |
| `deposit-quote` | `DepositSubsidy._quoteSubsidy` | no farming, liveness in the envelope, `liveness-dominates-lower-prices`, one `flow ...` theorem for each mainnet flow, and the sUSDS gap |
| `deposit-priced-gas` | `DepositSubsidy._pricedGas` | the priced gas against the gas that the transaction uses |
| `deposit-sweep-gas-ceiling` | `DepositSubsidy._sweepGasCeilingFor` | a ceiling of 0, and a token that the subsidy does not route, price no gas |
| `withdrawal-quote` | `PlainWithdrawalSubsidy.quoteSubsidy` | no farming against the modeled gas |

For each spec, solift links the extracted model to the bytecode with Halmos, proves its operator rows and the OpenZeppelin lemmas in the same build, checks sampled vectors, and proves the theorems. The flow theorems use the flows of `formulas/flows.py`. `subsidy_specs/equivalence.py` proves each extracted model equal to its formula in `subsidies.py`: the same value, reverts and outside for every input. The formula of the priced gas is the composition of the ceiling and the priced gas, in the order of `_sweepForSubsidy`.

## What it trusts and what it does not cover

- Trusted: the translator in `dsl.py` and `gen.py`, Halmos's EVM model, and the solvers (versions in `requirements.txt`). Halmos proves each row of the operator table on the bytecode, and the vectors check how the translator composes the rows on samples.
- Not covered: gas (forge measures it, and the premises above link the measurement to the chain), the input reads other than the meter (`test/Reads.halmos.t.sol`), and the payment paths other than the known gaps.
- A theorem holds only for the inputs where each `mulDiv` operand is below 2^128, because the OpenZeppelin lemma is proved there.

## Run it

From the repository root, with the aztec toolchain installed:

```sh
pip install -r l1-contracts/proofs/subsidies/requirements.txt
./l1-contracts/proofs/subsidies/check.sh
```

`PYTHON` and `HALMOS` select other commands. Each stage runs even when an earlier one fails, and the check fails at the end with the list of failed stages. After a change to `formulas/subsidies.py`, run `python3 -I formulas/gen.py` from this directory and commit `test/generated/SubsidyFormulas.sol`.
