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
2. `formulas/dsl.py` builds the same formula as z3 integer terms. `formulas/prove.py` proves the theorems on them: no farming for every config and input, liveness inside an envelope, and the liveness limits of the v6-prod config, read from `environments/deployments/seeds/v6-prod`. The config must be live at every gas price up to 5.1 gwei for every ETH price from $100 to $5,000.
3. Gas is not proved. The gas constants come from forge measurements and mainnet receipts. `prove.py` names the source of each constant.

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
3. Add its theorems to `formulas/prove.py`: no farming, with a witness that the hypotheses hold, and liveness at its production config from the seeds.
4. Add its entry to `formulas/registry.py`, with each known gap and its Linear issue.
5. Run `./check.sh`. A counterexample is the red test for the fix.

## What it trusts and what it does not cover

- Trusted: the translator in `dsl.py` and `gen.py`, Halmos's EVM model, and the solvers (versions in `requirements.txt`). Halmos proves each row of the operator table on the bytecode, and the vectors check how the translator composes the rows on samples.
- Not covered: gas, the input reads other than the meter (`test/Reads.halmos.t.sol`), and the payment paths other than the known gaps.
- A theorem holds only for the inputs where each `mulDiv` operand is below 2^128, because the OpenZeppelin lemma is proved there.

## Run it

From the repository root, with the aztec toolchain installed:

```sh
pip install -r l1-contracts/proofs/subsidies/requirements.txt
./l1-contracts/proofs/subsidies/check.sh
```

`PYTHON` and `HALMOS` select other commands. Each stage runs even when an earlier one fails, and the check fails at the end with the list of failed stages. After a change to `formulas/subsidies.py`, run `python3 -I formulas/gen.py` from this directory and commit `test/generated/SubsidyFormulas.sol`.
