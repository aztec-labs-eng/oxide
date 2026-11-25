# Subsidy check

This check finds each relayer subsidy under `l1-contracts/src`. It requires that each subsidy has passing forge tests or an exemption that a reviewer accepted. Today the only subsidy is `ProverSubsidy`, and it is exempt: it pays a flat amount for each prover claim and prices no gas.

Run the check from the repository root:

```sh
./l1-contracts/subsidy-check/check.sh
```

CI runs every forge test once, and `check.sh --forge-results` reads those results.

## Every subsidy is tested or exempt

`registry.py` lists each subsidy with the tests that it needs and its known gaps, or with the reason that it is exempt. The check finds each subsidy in the source: a contract whose name ends in `Subsidy`, a contract that reads the gas price, inherits a contract that does, or calls a library that does. A contract that only calls a subsidy contract is not a subsidy. The check fails when a subsidy has no entry, when another contract or library has the name of a subsidy, or when a test that an entry names did not pass. A tested subsidy that reads a price feed names the price-feed tests, or is in `NO_PRICE_FEED_TESTS` with a reason and its Linear issue.

An exemption has a reason and a hash of the contract's source: the imports of its file, its declaration, its body and each contract under `src` that it inherits. A change to any of them fails the check until a reviewer accepts the exemption again. The hash does not cover the libraries that the contract calls.

A known gap is a property that a subsidy does not meet today. It has a Linear issue, and a test with `Gap_OX<issue>_` in its name that passes while the gap is there. A fix makes this test fail, so the fix must also remove the gap test and the gap's entry.

### Where the subsidy tests are

Each subsidy test is in `test/subsidy-check/`, and the registry names it. A test file outside that folder is allowed only by name in `ALLOWED_OUTSIDE`, with a reason: `ProverSubsidy.t.sol` is one. The check fails on a subsidy test elsewhere and on a test in `test/subsidy-check/` that the registry does not name.

The check reads the source, so it does not find every subsidy. A reviewer must ask for an entry for a free function that reads the gas price, a contract that gets the gas price as an argument, and a contract that prices through an external call.

## Pricing tests

A tested subsidy has property tests that call its production pricing function. They show:

- **No farming**: the subsidy pays at most the gas that it prices, and at most its cap and its balance.
- **Liveness**: when the relayer's profit and the cap are large enough for the gas of the transaction, and the balance holds the cap, the payout is at least the payout that the relayer requires, with a margin of 1 token-wei.
- **Lower prices**: a transaction that is live stays live at every lower gas price and token price.
- **Exact quote**: for each input that the code accepts, the subsidy is its pricing formula.
- **Token decimals**: the quote is correct for a token that does not have 18 decimals.
- **Price feed**: the quote reads a price feed only while its answer is not negative, not dated ahead, and not too old. Each tested subsidy that reads a price feed has the tests that `registry.PRICE_FEED` names.

## Write a property test

- Make each input inside the premise of the property with `bound()`. Do not call `vm.assume`, and do not return early. Then each fuzz run tests the property. `registry.py` fails a fuzz test that does either. It also fails a fuzz test that calls `vm.assume` through a helper or a modifier in its file or in a test file that it imports, or through an assume helper of forge-std.
- For each property, add a test with fixed inputs at which the subsidy pays more than 0. A subsidy that pays nothing never overpays, so without this test a broken subsidy can pass the no-farming test.
- Add fixed tests at the boundaries, for example where the cap or the balance limits the payment. The fuzzer seldom finds an exact boundary.
- Test the exact quote for all the values that the code accepts, not only the values of real transactions, and test a token that does not have 18 decimals. A cast that cuts a value, or a wrong unit, can give the correct result at the values of real transactions.
- Put the test in `test/subsidy-check/`, in a file whose name contains `Subsidy` and a test contract whose name starts with the subsidy's name. Then add the test to the subsidy's entry in `registry.py`.

## Limits

Forge tests fixed inputs and samples, not every input. A change that is wrong only at inputs that no fixed test uses and the fuzzer does not sample can pass.
