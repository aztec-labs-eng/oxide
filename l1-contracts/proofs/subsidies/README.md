# Subsidy proof check

This check proves, for the relayer subsidies it links, that the subsidy never pays more than the gas it prices (no farming), and up to which gas price a relayer stays profitable under the production config (liveness). It proves these theorems on models that [solift](https://github.com/vezenovm/solift) extracts from the contracts' source and links to their bytecode. CI runs it in the `subsidy proof check (l1-contracts)` job of `.github/workflows/ci-forge.yml`.

Linked today, one solift spec for each function (`subsidy_specs/`):

| Contract | Function | Spec | Theorems |
| --- | --- | --- | --- |
| `DepositSubsidy` | `_quoteSubsidy` | `deposit-quote` | no farming, liveness in an envelope, `liveness-dominates-lower-prices`, one `flow ...` theorem for each mainnet flow, and the sUSDS gap |
| `DepositSubsidy` | `_pricedGas` | `deposit-priced-gas` | the priced gas against the gas that the transaction uses |
| `DepositSubsidy` | `_sweepGasCeilingFor` | `deposit-sweep-gas-ceiling` | a ceiling of 0, and a token that the subsidy does not route, price no gas |
| `PlainWithdrawalSubsidy` | `quoteSubsidy` | `withdrawal-quote` | no farming against the modeled gas |

## What it proves

![Halmos proves the Solidity that solift emits from the extracted model equal to the contract's bytecode, and the solvers prove the theorems on the model's SMT terms, which sampled vectors check against the emitted Solidity](https://github.com/vezenovm/solift/blob/dabb24581c383071d05e15ce4bf364b2c604b282/docs/proof-chain.png?raw=true)

For each spec, solift:

1. extracts a model of the function from the solc AST, with each outside read (storage, an external view call, `tx.gasprice`, `block.basefee`) as an input. Nobody writes the model: each run extracts it again, so the check follows each change of the source;
2. proves with Halmos that the model, emitted as Solidity, returns and reverts as the contract's bytecode does, for every input that the harness can produce (`src/SubsidyHarnesses.sol`, `test/SubsidySetup.sol`). The inputs, `tx.gasprice` and `block.basefee` included, are symbolic over the range of their types. The same build proves the operator rows and the OpenZeppelin `Math` lemmas that the models use;
3. checks the emitted Solidity against the model's SMT terms on sampled vectors, at the comparison boundaries and at random;
4. proves the theorems of the spec on the model's SMT terms with z3, then yices and cvc5. A theorem expected to prove needs a witness that its hypotheses hold. A known gap is an expected counterexample with its Linear issue.

Gas is not proved. The gas bounds come from forge measurements, which forge tests pin, and e2e checks them on chain (below).

The run fails when a result is not the expected one, and writes a record of every result (`results.json`), which the registry reads.

### What solift cannot check yet

Three Halmos checks in `test/` run on the bytecode directly, because solift cannot model these functions today:

- `check_read_openMeterMarksOnlyARelayerTransaction` (`test/Reads.halmos.t.sol`): `_openMeter` marks a call as a relayer transaction only when the executor sent it for itself, directly, with the payout in the subsidy's token. `_openMeter` writes the fields of the struct that it returns.

Known gaps are checks that hold today. A fix that changes the behavior they state makes them fail, and the fix then updates them:

- `check_gap_depositPricesEveryTokenAtOneDollar` (`test/KnownGaps.halmos.t.sol`) and `susds-resweep-no-farming`: the deposit subsidy counts an sUSDS share as $1 (OX-2234). `_tokenWeiPerEth` takes one value of a tuple from an external call.
- `check_gap_withdrawalPaysEverySubsidyInOneTransaction`: when a withdrawal of a transaction gets a subsidy, `paySubsidy` returns the same amount for the next withdrawal of the same transaction. The token stub moves no tokens, so the check is about the amounts that `paySubsidy` returns (OX-1709). It makes two calls, and a solift model is one call.

## Every subsidy is proved or exempt

`subsidy_specs/registry.py` lists each subsidy: proved, with its solift specs, the theorems and the Halmos checks it needs, and its known gaps, or exempt, with the reason. A subsidy is a contract or library under `l1-contracts/src` that has a name that ends in `Subsidy` or inherits an interface named `I...Subsidy`, that reads the gas price (`tx.gasprice` or `block.basefee`, in Solidity or in assembly), that inherits a subsidy under any name or import alias, or that calls a library that is a subsidy.

The check fails when:

- a subsidy has no entry, or an entry names a contract that is not a subsidy;
- the solift record has a failure, or an operator check did not pass;
- a proved entry names no spec or no theorem, or a spec that the record does not have;
- a spec's target is not a function of the subsidy or of its harness, its link check did not pass, or its vectors did not run or did not all agree;
- a theorem of the entry is not proved with a witness, or rests on `mulDiv` outside the domain where the lemma is proved. An expected counterexample is valid only as a gap;
- a mainnet flow has no theorem, or its theorem did not give its result;
- a Halmos check of the entry passes only in a test contract named after another subsidy;
- a gap has no Linear issue, or its check did not give the result it pins.

`subsidy_specs/test_registry.py` tests these rules: discovery on small sources (a subclass with another name, an import alias, an assembly read, a library and its callers), and the evidence rules on small records. Discovery reads source, so a reviewer must still ask for an entry when a free function reads the gas price, when a caller passes the price in as a parameter, or when another contract does the pricing through an external call.

To add a subsidy, or to change how one prices or pays:

1. Write or update its spec in `subsidy_specs/`: the target function, its read map, its link to a harness function that calls it, and its theorems: no farming, with a witness that the hypotheses hold. `solift reads <path>:<Contract>.<function> --root l1-contracts` prints the read map that a function needs.
2. For a new flow or execution variant, add its gas row to `gas.json` and its pin to the fork test. The flow theorems then check its liveness at its target.
3. Add its entry to `subsidy_specs/registry.py`, with each known gap and its Linear issue.
4. Run `./check.sh`. A counterexample is the red test for the fix.

## Liveness of each mainnet flow

![Each mainnet flow is live up to its target: solift proves one flow theorem per flow at its target corner, from forge-pinned gas bounds, and the domination theorem extends it to every lower price](docs/flow-liveness.png)

The `deposit-quote` spec proves this theorem, `liveness-dominates-lower-prices`, for every config:

> If a flow is live with a 1 token-wei margin at priced gas `coverGas - unpricedGas`, cover gas `coverGas`, a transaction gas price and an ETH price, then it is live for every transaction with cover gas at most `coverGas` and cover gas less priced gas at most `unpricedGas`, at every lower transaction gas price and ETH price, with any pot that holds the cap.

"Live" means that the quote does not revert, that no `mulDiv` operand reaches 2^128, and that the fee plus the subsidy reaches the payout that `OperationExecutor` requires. The theorem needs a transaction gas price at most the base fee plus `MAX_PRIORITY_FEE_WEI`, because the subsidy prices the gas only up to that price, but the executor charges the full `tx.gasprice`. Without the margin, rounding makes the theorem false.

So each flow needs one check at its target corner. A flow is one execution variant of one intent of one forwarding-table row, in an environment whose profile is on chain 1 (`subsidy_specs/flows.py`). Its fee is the row's sweep tip, and its config is the deposit policy of the row's bridge. Each flow must be live at its target gas price (5.1 gwei: a 5 gwei base fee plus the 0.1 gwei priority fee) at ETH $5,000, so it is live at every lower gas price and ETH price. `subsidy_specs/flow_theorems.py` adds one theorem for each flow to the spec. The check fails when:

- a flow is not live at its target. A flow that waits on a fix is a known gap in `flows.GAP_FLOWS`, with its Linear issue. Its theorem expects a counterexample, so the fix makes the check fail until its entry goes;
- a routed intent with a sweep gas ceiling above 0 has no gas row in `gas.json`, or the model does not cover it. The model covers deposits and registrations. An intent with a ceiling of 0 in the name-core seed gets no subsidy (`sweep-gas-ceiling-zero-prices-no-gas`), so the check skips it;
- a routed row's bridge has a value that is not a number, such as a placeholder.

An environment with no forwarding table has no routes and adds no flow.

A USDC or USDT SIPA can hold DAI when its sweep runs: anyone can send DAI to it, and a depositor can fund it with DAI and a stablecoin. The sweep then deposits that DAI with the swapped DAI, and the subsidy prices less gas than the sweep uses, because its refund estimate expects an empty DAI balance. Each of these variants has a gas row (`idleDai`), measured with 1 wei of DAI in the SIPA, and each is a known gap (OX-2327).

`gas.json` has two upper bounds for each execution variant: `coverGas`, on the `gasToCover` that the relayer submits, and `unpricedGas`, on that gas less the gas that the subsidy prices. `test/fork/DepositSubsidy.gasRows.fork.t.sol` measures each variant on pinned mainnet state and fails when a bound is below its measurement, or more than 10% (cover) or 500 gas (unpriced) above it. Each row is measured in the costly state: a new inbox bucket, cold accounts, a relayer that holds none of the payout token, and the production fees of the seed row. The test also relays each variant from a relayer that holds the payout token, and fails when the subsidy prices more gas than that transaction uses. The bounds rest on these premises:

- The relayer's first gas limit, 3/2 of the gas used, succeeds, so the `gasToCover` that it submits is the simulated gas plus its calldata padding (768 gas).
- The fork transaction becomes the chain transaction by a calibrated offset (`forkToChainRelay`). The meter sees all of that difference, so the chain prices it, up to the subsidy's gas ceiling. Where the ceiling clips, the unpriced bound counts the clipped gas. Where the EIP-3529 refund cap can bind, it adds a fifth of the offset.
- The EIP-7623 calldata floor does not bind. The pin tests check this.
- An sUSDS share is worth at least $1. The subsidy values a share at $1 (a known gap), and the relayer at the share price, so a flow that is live at $1 a share is live at any share price.

The e2e rungs of `e2e_deposit_subsidy/sweeps` check the chain-checked rows against real receipts on the e2e chain: the `gasToCover` that the relayer submits is within `coverGas`, and the gas that the subsidy does not price is within `unpricedGas`. The deposit rows are checked at the target corner. The registration row is checked at a 5 gwei base fee and ETH $2,741, because its flow is not live at its target (OX-2320). There, the rung shows that the e2e registration is within the row's bounds and live. It does not show that the row is live: at its bounds, the row is live only up to 3.3 gwei at ETH $2,741. The e2e chain uses a mock token, not mainnet DAI, so these checks cover the gas of the executor, the subsidy, the SIPA and the portal, but not the gas of the token. The other rows are calibrated: their fork measurement and the premises are the evidence.

`subsidy_specs/limits.py` is a tool for config decisions. For each flow, it prints the highest gas price at which the flow is live, and the smallest `maxSubsidyPerOperation` and `targetRelayerProfit` that meet its target, on the same model.

## What it trusts and what it does not cover

- Trusted: solift's translation of a model to SMT terms (the vectors check it on samples), Halmos's EVM model, the solvers, the compiler, and the harness. solift is pinned by commit in `requirements.txt`, with the versions of Halmos and the solvers that it pins.
- The model follows the source. An edit to a linked function passes when the theorems still hold for it, so the theorems carry the intent, and a reviewer reads the change of the arithmetic in the contract's diff. For example, `priced-gas-at-most-gas-used` assumes that the refund estimate is a sound bound, so the check accepts any refund constant. The fork gas rows find an overpricing only in the relays and states that they measure.
- Not covered: gas (forge measures it, and the premises above link the measurement to the chain), the input reads other than the meter (`test/Reads.halmos.t.sol`), the eligibility in `_sweepForSubsidy` around the priced gas, and the payment paths other than the known gaps.
- An external view call and a cut point (`_tokenWeiPerEth()` in the withdrawal quote) are inputs, and the model assumes that they do not revert.
- A theorem holds only for the inputs where each `mulDiv` operand is below 2^128, because the OpenZeppelin lemma is proved there. The registry refuses a theorem that does not keep its operands there.

## Run it

From the repository root, with the aztec toolchain installed:

```sh
pip install -r l1-contracts/proofs/subsidies/requirements.txt
./l1-contracts/proofs/subsidies/check.sh
```

`PYTHON`, `HALMOS` and `SOLIFT` select other commands. Each stage runs even when an earlier one fails, and the check fails at the end with the list of failed stages. To run only the solift specs, from this directory: `SOLIFT_FORGE=aztec-forge solift run subsidy_specs.specs:SPECS --root ../..`.
