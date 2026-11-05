# Subsidy proof check

This check proves, for the relayer subsidies it links, that the subsidy never pays more than the gas it prices (no farming). It proves these theorems on models that [solift](https://github.com/vezenovm/solift) extracts from the contracts' source and links to their bytecode. CI runs it in the `subsidy proof check (l1-contracts)` job of `.github/workflows/ci-forge.yml`.

Linked today, one solift spec for each function (`subsidy_specs/`):

| Contract | Function | Spec | Theorems |
| --- | --- | --- | --- |
| `DepositSubsidy` | `_quoteSubsidy` | `deposit-quote` | no farming, liveness in an envelope |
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

Gas is not proved.

The run fails when a result is not the expected one, and writes a record of every result (`results.json`), which the registry reads.

### What solift cannot check yet

Three Halmos checks in `test/` run on the bytecode directly, because solift cannot model these functions today:

- `check_read_openMeterMarksOnlyARelayerTransaction` (`test/Reads.halmos.t.sol`): `_openMeter` marks a call as a relayer transaction only when the executor sent it for itself, directly, with the payout in the subsidy's token. `_openMeter` writes the fields of the struct that it returns.

Known gaps are checks that hold today. A fix that changes the behavior they state makes them fail, and the fix then updates them:

- `check_gap_depositPricesEveryTokenAtOneDollar` (`test/KnownGaps.halmos.t.sol`): the deposit subsidy counts an sUSDS share as $1 (OX-2234). `_tokenWeiPerEth` takes one value of a tuple from an external call.
- `check_gap_withdrawalPaysEverySubsidyInOneTransaction`: when a withdrawal of a transaction gets a subsidy, `paySubsidy` returns the same amount for the next withdrawal of the same transaction. The token stub moves no tokens, so the check is about the amounts that `paySubsidy` returns (OX-1709). It makes two calls, and a solift model is one call.

## Every subsidy is proved or exempt

`subsidy_specs/registry.py` lists each subsidy: proved, with its solift specs, the theorems and the Halmos checks it needs, and its known gaps, or exempt, with the reason. A subsidy is a contract or library under `l1-contracts/src` that has a name that ends in `Subsidy` or inherits an interface named `I...Subsidy`, that reads the gas price (`tx.gasprice` or `block.basefee`, in Solidity or in assembly), that inherits a subsidy under any name or import alias, or that calls a library that is a subsidy.

The check fails when:

- a subsidy has no entry, or an entry names a contract that is not a subsidy;
- the solift record has a failure, or an operator check did not pass;
- a proved entry names no spec or no theorem, or a spec that the record does not have;
- a spec's target is not a function of the subsidy or of its harness, its link check did not pass, or its vectors did not run or did not all agree;
- a theorem of the entry is not proved with a witness, or rests on `mulDiv` outside the domain where the lemma is proved. An expected counterexample is valid only as a gap;
- a Halmos check of the entry passes only in a test contract named after another subsidy;
- a gap has no Linear issue, or its check did not give the result it pins.

`subsidy_specs/test_registry.py` tests these rules: discovery on small sources (a subclass with another name, an import alias, an assembly read, a library and its callers), and the evidence rules on small records. Discovery reads source, so a reviewer must still ask for an entry when a free function reads the gas price, when a caller passes the price in as a parameter, or when another contract does the pricing through an external call.

To add a subsidy, or to change how one prices or pays:

1. Write or update its spec in `subsidy_specs/`: the target function, its read map, its link to a harness function that calls it, and its theorems: no farming, with a witness that the hypotheses hold. `solift reads <path>:<Contract>.<function> --root l1-contracts` prints the read map that a function needs.
2. Add its entry to `subsidy_specs/registry.py`, with each known gap and its Linear issue.
3. Run `./check.sh`. A counterexample is the red test for the fix.

## What it trusts and what it does not cover

- Trusted: solift's translation of a model to SMT terms (the vectors check it on samples), Halmos's EVM model, the solvers, the compiler, and the harness. solift is pinned by commit in `requirements.txt`, with the versions of Halmos and the solvers that it pins.
- The Solidity is the only source of truth. Each run extracts the model again, so a change to a linked function, or a new compiler version, passes when the theorems still hold for it. A change of what a subsidy must guarantee is a change of its theorems.
- Not covered: gas, the input reads other than the meter (`test/Reads.halmos.t.sol`), the eligibility in `_sweepForSubsidy` around the priced gas, and the payment paths other than the known gaps.
- An external view call and a cut point (`_tokenWeiPerEth()` in the withdrawal quote) are inputs, and the model assumes that they do not revert.
- A theorem holds only for the inputs where each `mulDiv` operand is below 2^128, because the OpenZeppelin lemma is proved there. The registry refuses a theorem that does not keep its operands there.

## Run it

From the repository root, with the aztec toolchain installed:

```sh
pip install -r l1-contracts/proofs/subsidies/requirements.txt
./l1-contracts/proofs/subsidies/check.sh
```

`PYTHON`, `HALMOS` and `SOLIFT` select other commands. Each stage runs even when an earlier one fails, and the check fails at the end with the list of failed stages. To run only the solift specs, from this directory: `SOLIFT_FORGE=aztec-forge solift run subsidy_specs.specs:SPECS --root ../..`.
