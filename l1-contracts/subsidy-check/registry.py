"""The subsidy contracts that the subsidy check knows, and the forge evidence that each one needs.

A subsidy is a contract or library under l1-contracts/src that:

- has a name that ends in `Subsidy`, or inherits an interface named `I...Subsidy`;
- reads the gas price: `tx.gasprice` or `block.basefee`, or `gasprice()` or `basefee()` in assembly;
- inherits a subsidy, under any name or import alias, through any number of parents; or
- calls a library that is a subsidy, or attaches it with `using ... for`.

Each one is either tested, with the forge tests that it needs and its known gaps, or exempt, with the reason and a hash
of its source. A change to the source of an exempt contract fails the check until a reviewer accepts the exemption
again and updates the hash. A test is
named `path:Contract.function`. check.sh runs this on the `forge test --json` results of the subsidy tests, and it
fails when:

- a subsidy is not in the registry, or the registry names a contract that is not a subsidy (a stale entry);
- a tested subsidy names no test;
- a named test is outside the subsidy tests (`EVIDENCE`), or in a test contract whose name does not start with its
  subsidy's name;
- a named test is not in the results, did not pass, or was skipped, or a result is malformed;
- a test is named twice;
- a named fuzz test had no runs, or calls `vm.assume` or returns early, so that some runs test nothing;
- a gap has no Linear issue, or its test's name does not carry it;
- an exemption has no reason, or its source hash is not the hash of the contract's source today;
- the gas rows of gas.json and the state matrix of states.json do not map one to one (gas_rows.py).

Each gas row's fork pin is evidence of DepositSubsidy, so each pin must pass. So is the corner test of each mainnet
flow (gen.py): a live flow's corner test and its lower-price test, and a known gap's shortfall test with its issue.
So is each flow's settlement on the fork and its farming test, with their known gaps (flows.SETTLEMENT_GAP_FLOWS and
flows.FARMING_GAP_FLOWS).

The discovery reads source, so it cannot see a free function that reads the gas price, a price that a caller passes in
as a parameter, or pricing that another contract does through an external call. A reviewer asks for those.

Run: python3 -I registry.py <forge test --json results>
"""

import hashlib
import json
import pathlib
import re
import sys
from dataclasses import dataclass

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import flows  # noqa: E402
import gas_rows  # noqa: E402
import gen  # noqa: E402

L1 = pathlib.Path(__file__).resolve().parents[1]
SRC = L1 / "src"
# The subsidy tests. check.sh runs them with --json, and the main forge step of CI skips them.
EVIDENCE = "test/**/*Subsidy*"


@dataclass(frozen=True)
class Gap:
    issue: str
    """The Linear issue of the gap, such as OX-2234."""
    test: str
    """A test that passes while the gap is there. Its name carries the issue, such as testFuzz_Gap_OX2234_..."""


@dataclass(frozen=True)
class Tested:
    tests: tuple[str, ...]
    gaps: tuple[Gap, ...] = ()


@dataclass(frozen=True)
class Exempt:
    reason: str
    source: str = ""
    """The `source_hash` of the contract when a reviewer accepted the exemption."""


def suite(path: str, contract: str, *functions: str) -> tuple[str, ...]:
    return tuple(f"{path}:{contract}.{function}" for function in functions)


DEPOSIT_QUOTE = "test/subsidy-check/subsidies/DepositSubsidy.quote.t.sol"
DEPOSIT_METER = "test/subsidy-check/subsidies/DepositSubsidy.meter.t.sol"
DEPOSIT_PAYMENT = "test/subsidy-check/subsidies/DepositSubsidy.payment.t.sol"
WITHDRAWAL_QUOTE = "test/subsidy-check/subsidies/PlainWithdrawalSubsidy.quote.t.sol"
MIGRATION_QUOTE = "test/subsidy-check/subsidies/MigrationSubsidy.quote.t.sol"
MIGRATION_FARM_SAFETY = "test/periphery/migration/MigrationSubsidy.farmSafety.t.sol"
GAS_ROW_SUITE = "DepositSubsidyGasRowsForkTest"


def gas_row_pins() -> tuple[str, ...]:
    """The fork pin of each gas row, from its `test` field (`path:function`)."""
    pins = []
    for _, test in sorted(gas_rows.pin_tests().items()):
        path, _, function = test.partition(":")
        pins.append(f"{path}:{GAS_ROW_SUITE}.{function}")
    return tuple(pins)


def flow_corner_tests() -> tuple[tuple[str, ...], tuple[Gap, ...]]:
    """The corner tests of each mainnet flow that must be live, and a gap for each one that is a known gap."""
    found, _, _ = flows.flows()
    suite_id = f"{gen.CORNERS.relative_to(L1)}:{gen.CORNER_SUITE}"
    tests, gaps = [], []
    for f in found:
        issue = flows.GAP_FLOWS.get(f.id)
        if issue is None:
            tests += [f"{suite_id}.{gen.corner_test(f)}", f"{suite_id}.{gen.lower_test(f)}"]
        else:
            gaps.append(Gap(issue, f"{suite_id}.{gen.corner_test(f)}"))
    return tuple(tests), tuple(gaps)


LIVE_FLOW_TESTS, GAP_FLOW_TESTS = flow_corner_tests()


def flow_settlement_tests() -> tuple[tuple[str, ...], tuple[Gap, ...]]:
    """The settlement and farming tests of each mainnet flow, and a gap for each known settlement or farming gap."""
    found, _, _ = flows.flows()
    suite_id = f"{gen.SETTLEMENTS.relative_to(L1)}:{gen.SETTLEMENT_SUITE}"
    tests, gaps = [], []
    for f in found:
        for gap_flows, test in ((flows.SETTLEMENT_GAP_FLOWS, gen.settlement_test(f)),
                                (flows.FARMING_GAP_FLOWS, gen.farming_test(f))):  # fmt: skip
            issue = gap_flows.get(f.id)
            if issue is None:
                tests.append(f"{suite_id}.{test}")
            else:
                gaps.append(Gap(issue, f"{suite_id}.{test}"))
    return tuple(tests), tuple(gaps)


SETTLEMENT_TESTS, SETTLEMENT_GAP_TESTS = flow_settlement_tests()
SETTLEMENT_STATES = "test/subsidy-check/fork/DepositSubsidy.settlementStates.fork.t.sol"
WITHDRAWAL_BATCHED_EXIT = "test/subsidy-check/subsidies/PlainWithdrawalSubsidy.batchedExit.t.sol"

SUBSIDIES = {
    "DepositSubsidy": Tested(
        tests=(
            *suite(
                DEPOSIT_QUOTE,
                "DepositSubsidyQuoteTest",
                "testFuzz_GivenAnyInput_ThenTheSubsidyIsAtMostThePricedGasCostTheCapAndThePot",
                "test_GivenARelayerTransaction_ThenTheNoFarmingBoundIsReachedWithAPositivePayment",
                "testFuzz_GivenTheEnvelope_ThenTheFeeAndTheSubsidyPayTheRequiredPayout",
                "testFuzz_GivenNoMargin_ThenThePayoutIsShortByAtMostOneTokenWei",
                "test_GivenTheSmallestProfitWithoutTheMargin_ThenThePayoutIsShortByOneTokenWei",
                "testFuzz_GivenTheSmallestProfitThatPays_ThenThePayoutLandsExactlyOnTheRequiredPayout",
                "test_GivenAResidueThatLeavesSlack_ThenThePayoutIsOneAboveTheRequiredPayout",
                "test_GivenAResidueThatLeavesNoSlack_ThenThePayoutIsTheRequiredPayout",
                "testFuzz_GivenALiveCorner_ThenEveryLowerPriceAndEverySmallerTransactionIsLive",
                "test_GivenTheFeeAtTheProfit_ThenTheSubsidyIsTheGasCost",
                "test_GivenAFeeBelowTheProfit_ThenTheFeeCapsTheProfit",
                "test_GivenAFeeAboveTheProfit_ThenTheSurplusComesOffTheGasCost",
                "test_GivenATargetPayoutAtTheFee_ThenTheSubsidyIsZero",
                "test_GivenTheCapBinds_ThenTheSubsidyIsTheCap",
                "test_GivenThePotHoldsTheQuote_ThenItPaysTheQuote",
                "test_GivenAFractionalGasCost_ThenItIsRoundedDown",
                "test_GivenATipBelowTheCap_ThenTheWholeGasPriceIsPriced",
                "test_GivenATipAtTheCap_ThenTheWholeGasPriceIsPriced",
                "test_GivenATipAboveTheCap_ThenTheGasPriceIsPricedAtTheBaseFeePlusTheCap",
                "test_GivenNoPricedGas_ThenTheSubsidyIsZero",
                "testFuzz_GivenAnyInputIncludingALargeTargetPayout_ThenTheSubsidyIsExactlyTheFeeOffsetQuote",
                "test_GivenATargetPayoutAbove2To128_ThenTheSubsidyIsTheCap",
                "testFuzz_GivenATokenWithAnyDecimals_ThenTheTokenWeiPerEthScalesWithItsDecimals",
                "test_GivenASixDecimalToken_ThenTheQuotePaysTheGasInTheUnitsOfTheToken",
            ),
            *suite(
                DEPOSIT_METER,
                "DepositSubsidyMeterTest",
                "testFuzz_GivenAnUnclippedRelay_ThenThePricedGasIsTheGrossGasLessTheProtocolRefunds",
                "test_GivenARefundAboveAFifthOfTheGross_ThenAFifthOfTheGrossIsSubtracted",
                "test_GivenARefundAtAFifthOfTheGross_ThenTheRefundIsSubtractedWhole",
                "testFuzz_GivenSoundGasBounds_ThenThePricedGasIsAtMostTheChargedGas",
                "testFuzz_GivenAnUnpricedRefund_ThenTheOverpricingIsAtMostThatRefund",
                "test_GivenAnUnpricedRefund_ThenThePricedGasIsAboveTheChargedGas",
                "testFuzz_GivenACeiling_ThenThePricedGasIsAtMostTheCeilingPlusTheFreshBalanceGas",
                "testFuzz_GivenACeilingOfZero_ThenEveryTokenGetsAZeroCeiling",
                "testFuzz_GivenATokenThatItDoesNotRoute_ThenTheCeilingIsZero",
                "test_GivenARoutedToken_ThenTheCeilingAddsItsAllowances",
                "testFuzz_GivenEachCallerRelayerAndPayoutCategory_ThenOnlyARelayerTransactionIsMetered",
            ),
            *suite(
                DEPOSIT_PAYMENT,
                "DepositSubsidyPaymentTest",
                "test_GivenARelayerTransactionWhoseFeePaysTheTarget_ThenTheSubsidySendsNoTransfer",
                "test_GivenAnIntentWithACeilingOfZero_WhenAFirstSweepIsRelayed_ThenTheSubsidyPaysNothing",
                "test_GivenAnIntentWithACeiling_WhenAFirstSweepIsRelayed_ThenTheSubsidyPays",
            ),
            *gas_row_pins(),
            *LIVE_FLOW_TESTS,
            *SETTLEMENT_TESTS,
            *suite(
                SETTLEMENT_STATES,
                "DepositSubsidySettlementStatesForkTest",
                "test_GivenACreditBelowTheMinimum_ThenTheSubsidyPaysNothingAndTheRelayerDefers",
                "test_GivenAnIntentWithACeilingOfZero_ThenTheSubsidyPaysNothingAndTheRelayerDefers",
                "test_GivenACapOneTokenWeiBelowTheRelayersCost_ThenTheRelayerDefers",
                "test_GivenACapAtTheRelayersCost_ThenTheRelayerSendsAndTheExecutorAccepts",
                "test_GivenAnEmptyPot_ThenTheRelayerDefersUntilThePotIsFunded",
                "test_GivenAPartlyFundedPot_ThenTheSubsidyIsThePot",
                "test_GivenTheSusdsResweepWhereItsSubsidyTurnsOff_ThenTheFeeAlonePaysWithNoTransfer",
                "test_GivenADustyExecutor_ThenARelayerThatHoldsTheTokenGainsNothing",
            ),
        ),
        gaps=(
            Gap(
                "OX-2234",
                f"{DEPOSIT_QUOTE}:DepositSubsidyQuoteTest."
                "testFuzz_Gap_OX2234_GivenAnyFeedAnswer_ThenEveryTokenIsPricedAtOneDollar",
            ),
            *GAP_FLOW_TESTS,
            *SETTLEMENT_GAP_TESTS,
        ),
    ),
    "PlainWithdrawalSubsidy": Tested(
        tests=suite(
            WITHDRAWAL_QUOTE,
            "PlainWithdrawalSubsidyQuoteTest",
            "testFuzz_GivenAnyInput_ThenTheSubsidyPaysAtMostTheModeledGasAboveTheStartPrice",
            "test_GivenAPriceAboveTheStartPrice_ThenTheNoFarmingBoundIsReachedWithAPositivePayment",
            "testFuzz_GivenTheEnvelope_ThenTheTipAndTheSubsidyPayTheRequiredPayout",
            "test_GivenAMarginOnTheUncoveredCost_ThenThePayoutCanLandExactlyOnTheRequiredPayout",
            "testFuzz_GivenALiveCorner_ThenEveryLowerPriceAndEverySmallerTransactionIsLive",
            "test_GivenAPriceAtTheStartPrice_ThenTheSubsidyIsZero",
            "test_GivenAPriceAtTheStartPriceAndAFeedThatReverts_ThenTheSubsidyIsZeroWithoutAFeedRead",
            "test_GivenTheCapBinds_ThenTheSubsidyIsTheCap",
            "test_GivenAPartlyFundedPot_ThenTheSubsidyIsThePot",
            "test_GivenATipAboveTheCap_ThenTheGasPriceIsPricedAtTheBaseFeePlusTheCap",
            "testFuzz_GivenAnyInputIncludingALargePayout_ThenTheSubsidyIsExactlyTheModeledGasAboveTheStartPrice",
            "testFuzz_GivenATokenWithAnyDecimals_ThenTheTokenWeiPerEthScalesWithItsDecimals",
            "test_GivenASixDecimalToken_ThenTheQuotePaysTheGasInTheUnitsOfTheToken",
        ),
        gaps=(
            Gap(
                "OX-1709",
                f"{WITHDRAWAL_QUOTE}:PlainWithdrawalSubsidyQuoteTest."
                "testFuzz_Gap_OX1709_GivenTwoWithdrawalsInOneTransaction_ThenBothArePaid",
            ),
            Gap(
                "OX-1709",
                f"{WITHDRAWAL_BATCHED_EXIT}:PlainWithdrawalSubsidyBatchedExitTest."
                "test_Gap_OX1709_GivenTwoWithdrawalsInOneTransaction_ThenBothGetASubsidy",
            ),
        ),
    ),
    "MigrationSubsidy": Tested(
        tests=(
            *suite(
                MIGRATION_QUOTE,
                "MigrationSubsidyQuoteTest",
                "testFuzz_GivenAnyInput_ThenTheSubsidyIsAtMostTheGasCostPlusTheProfitTheCapAndThePot",
                "testFuzz_GivenTheEnvelope_ThenTheSubsidyPaysTheRequiredPayout",
                "testFuzz_GivenALiveCorner_ThenEveryLowerPriceAndEverySmallerTransactionIsLive",
                "test_GivenNoPricedGasOrNoTokenPrice_ThenTheSubsidyIsZero",
                "test_GivenAZeroGasPrice_ThenTheSubsidyIsTheProfit",
                "test_GivenAProfit_ThenTheSubsidyIsTheGasCostPlusTheProfit",
                "test_GivenTheCapOrThePotBinds_ThenTheSubsidyIsClamped",
                "test_GivenAFractionalGasCost_ThenItIsRoundedDown",
                "test_GivenATipAboveTheCap_ThenTheGasPriceIsCappedAtTheBaseFeePlusTheCap",
                "testFuzz_GivenAnyInputIncludingALargePayout_ThenTheSubsidyIsExactlyTheGasCostPlusTheProfit",
                "testFuzz_GivenATokenWithAnyDecimals_ThenTheTokenWeiPerEthScalesWithItsDecimals",
                "test_GivenASixDecimalToken_ThenTheQuotePaysTheGasInTheUnitsOfTheToken",
            ),
            *suite(
                MIGRATION_FARM_SAFETY,
                "MigrationSubsidyFarmSafetyTest",
                "test_GivenARelayerTransaction_ThenTheMigrationIsPaid",
                "test_GivenAnUnfrozenSource_WhenAWithdrawalIsRelayed_ThenTheMigrationLandsAndThePotIsUntouched",
                "test_GivenADirectCallToThePortal_ThenTheMigrationLandsAndThePotIsUntouched",
                "test_GivenAContractCaller_ThenTheMigrationLandsAndThePotIsUntouched",
                "test_GivenAnotherPayoutToken_ThenTheMigrationLandsAndThePotIsUntouched",
                "test_GivenAMigratedAmountUnderTheFloor_ThenTheMigrationLandsAndThePotIsUntouched",
                "test_GivenAMigratedAmountAtTheFloor_ThenTheMigrationIsPaid",
            ),
        ),
    ),
    "ProverSubsidy": Exempt("It pays a flat amount per claim that the owner sets. It prices no gas.", "b4b2807234cf"),
    "OperationExecutor": Exempt(
        "It reads tx.gasprice to require that the payout covers the relayer's gas. It pays nothing from a pot.",
        "5820fff493dc",
    ),
}

COMMENT_OR_STRING = re.compile(r"//[^\n]*|/\*.*?\*/|\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'", re.S)
DECLARATION = re.compile(r"\b(contract|library|interface)\s+(\w+)\s*(?:is\s+([^{]*))?\{")
IMPORT_LIST = re.compile(r"\bimport\s*\{([^}]*)\}")
ALIAS = re.compile(r"\b(\w+)\s+as\s+(\w+)")
GAS_PRICE_READ = re.compile(r"\btx\s*\.\s*gasprice\b|\bblock\s*\.\s*basefee\b|\b(?:gasprice|basefee)\s*\(\s*\)")
INTERFACE_SUBSIDY = re.compile(r"I\w*Subsidy")
ISSUE = re.compile(r"[A-Z]+-\d+")
TEST_ID = re.compile(r"^(?P<path>[^:]+\.sol):(?P<contract>\w+)\.(?P<function>\w+)$")
SKIPS_A_RUN = re.compile(r"\bvm\s*\.\s*assume\s*\(|\breturn\s*;")
USING = re.compile(r"\busing\s+(\w+)\s+for\b")


@dataclass(frozen=True)
class Unit:
    kind: str
    name: str
    bases: tuple[str, ...]
    body: str
    uses: tuple[str, ...] = ()
    """The libraries that `using ... for` attaches in the unit, or at the level of its file."""


def _body(code: str, open_brace: int) -> str:
    depth = 0
    for i in range(open_brace, len(code)):
        if code[i] == "{":
            depth += 1
        elif code[i] == "}":
            depth -= 1
            if depth == 0:
                return code[open_brace + 1 : i]
    return code[open_brace + 1 :]


def _bases(text: str, aliases: dict) -> tuple[str, ...]:
    """The names in an `is` list, without constructor arguments, with each import alias resolved."""
    names, depth, current = [], 0, ""
    for ch in text + ",":
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            name = current.strip().split(".")[-1]
            if name:
                names.append(aliases.get(name, name))
            current = ""
            continue
        if depth == 0 and ch not in "()":
            current += ch
    return tuple(names)


def units(src: pathlib.Path) -> list[Unit]:
    codes = [COMMENT_OR_STRING.sub(" ", path.read_text()) for path in sorted(src.rglob("*.sol"))]
    aliases = {}
    for code in codes:
        for imported in IMPORT_LIST.finditer(code):
            for original, alias in ALIAS.findall(imported.group(1)):
                aliases[alias] = original
    found = []
    for code in codes:
        declarations = [(m, _body(code, m.end() - 1)) for m in DECLARATION.finditer(code)]
        file_level = code
        for m, body in declarations:
            start = m.end()
            file_level = file_level[:start] + " " * len(body) + file_level[start + len(body) :]
        file_uses = {aliases.get(n, n) for n in USING.findall(file_level)}
        for m, body in declarations:
            kind, name, bases = m.group(1), m.group(2), m.group(3) or ""
            uses = tuple(sorted(file_uses | {aliases.get(n, n) for n in USING.findall(body)}))
            found.append(Unit(kind, name, _bases(bases, aliases), body, uses))
    return found


def source_hash(body: str) -> str:
    """A hash of a unit's source without comments, strings and spacing, so that a format change keeps it."""
    return hashlib.sha256(" ".join(body.split()).encode()).hexdigest()[:12]


def source_hashes(src: pathlib.Path = SRC) -> dict[str, str]:
    return {u.name: source_hash(u.body) for u in units(src)}


def subsidy_contracts(src: pathlib.Path = SRC) -> dict[str, str]:
    """Each subsidy under `src`, with the reason it is one."""
    candidates = [u for u in units(src) if u.kind != "interface"]
    found = {}
    for u in candidates:
        if u.name.endswith("Subsidy"):
            found[u.name] = "its name ends in Subsidy"
        elif any(INTERFACE_SUBSIDY.fullmatch(b) for b in u.bases):
            found[u.name] = "it inherits an I...Subsidy interface"
        elif GAS_PRICE_READ.search(u.body):
            found[u.name] = "it reads the gas price"
    libraries = {u.name for u in candidates if u.kind == "library"}
    changed = True
    while changed:
        changed = False
        for u in candidates:
            if u.name in found:
                continue
            parent = next((b for b in u.bases if b in found), None)
            library = next(
                (lib for lib in found if lib in libraries and (re.search(rf"\b{lib}\s*\.", u.body) or lib in u.uses)),
                None,
            )
            if parent or library:
                found[u.name] = f"it inherits {parent}" if parent else f"it calls the library {library}"
                changed = True
    return found


def glob_regex(glob: str) -> re.Pattern:
    """A regex for a path glob where `**/` matches any number of directories and `*` matches within one."""
    out, i = "", 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif glob[i] == "*":
            out, i = out + "[^/]*", i + 1
        else:
            out, i = out + re.escape(glob[i]), i + 1
    return re.compile(out + r"\Z")


def _function_source(path: pathlib.Path, function: str) -> str | None:
    if not path.exists():
        return None
    code = COMMENT_OR_STRING.sub(" ", path.read_text())
    m = re.search(rf"\bfunction\s+{function}\s*\(", code)
    if m is None:
        return None
    return _body(code, code.index("{", m.end()))


class Results:
    """The results of `forge test --json`, by suite (`path:Contract`) and test function name."""

    def __init__(self, raw):
        self.problems: list[str] = []
        self.tests: dict[tuple[str, str], list[tuple[str, dict]]] = {}
        if not isinstance(raw, dict):
            self.problems.append("forge: the results are not a map of suites")
            return
        for suite_id, result in raw.items():
            tests = result.get("test_results") if isinstance(result, dict) else None
            if not isinstance(tests, dict):
                self.problems.append(f"forge: the suite {suite_id} has no test results")
                continue
            for signature, test in tests.items():
                if not isinstance(test, dict) or "status" not in test or "kind" not in test:
                    self.problems.append(f"forge: the result of {suite_id} {signature} is malformed")
                    continue
                name = signature.partition("(")[0]
                self.tests.setdefault((suite_id, name), []).append((signature, test))

    def get(self, suite_id: str, name: str) -> list[tuple[str, dict]]:
        return self.tests.get((suite_id, name), [])


def _test_problems(owner: str, test_id: str, results: Results, root: pathlib.Path) -> list[str]:
    m = TEST_ID.match(test_id)
    if m is None:
        return [f"{owner}: {test_id} is not a test name of the form path:Contract.function"]
    path, contract, function = m.group("path"), m.group("contract"), m.group("function")
    found = []
    if not glob_regex(EVIDENCE).match(path):
        found.append(f"{owner}: {test_id} is outside the subsidy tests ({EVIDENCE}), so check.sh does not run it")
    if not contract.startswith(owner):
        found.append(f"{owner}: {test_id} is in a test contract that is not named after {owner}")
    matches = results.get(f"{path}:{contract}", function)
    if not matches:
        return found + [f"{owner}: {test_id} is not in the forge results"]
    if len(matches) > 1:
        return found + [f"{owner}: {test_id} names {len(matches)} tests with that name"]
    signature, test = matches[0]
    status = test["status"]
    if status == "Skipped":
        found.append(f"{owner}: {test_id} was skipped")
    elif status != "Success":
        found.append(f"{owner}: {test_id} did not pass ({status}: {test.get('reason')})")
    fuzz = test["kind"].get("Fuzz") if isinstance(test["kind"], dict) else None
    if fuzz is not None:
        if not fuzz.get("runs"):
            found.append(f"{owner}: {test_id} is a fuzz test with no runs")
        body = _function_source(root / path, function)
        if body is None:
            found.append(f"{owner}: {test_id}: the source of {signature} is not in {path}")
        elif SKIPS_A_RUN.search(body):
            found.append(f"{owner}: {test_id} calls vm.assume or returns early, so some runs test nothing")
    return found


def problems(
    raw: dict,
    contracts: dict | None = None,
    entries: dict = SUBSIDIES,
    root: pathlib.Path = L1,
    sources: dict | None = None,
) -> list[str]:
    """The problems of the registry. With no `contracts`, it reads l1-contracts/src for them and for `sources`."""
    found = []
    if contracts is None:
        contracts = subsidy_contracts()
        sources = source_hashes() if sources is None else sources
    sources = sources or {}
    for name in sorted(contracts.keys() - entries.keys()):
        found.append(f"{name} is a subsidy ({contracts[name]}) with no entry in the registry: test or exempt it")
    for name in sorted(entries.keys() - contracts.keys()):
        found.append(f"the registry names {name}, which is not a subsidy under l1-contracts/src")
    results = Results(raw)
    found += results.problems
    named: dict[str, str] = {}
    for name, entry in entries.items():
        if isinstance(entry, Exempt):
            if not entry.reason.strip():
                found.append(f"{name}: its exemption has no reason")
            if name in contracts and name in sources and entry.source != sources[name]:
                found.append(
                    f"{name}: its source changed since a reviewer accepted its exemption: review the reason, "
                    f'then set its source hash to "{sources[name]}"'
                )
            continue
        if not entry.tests:
            found.append(f"{name}: names no test")
        for test_id in (*entry.tests, *(gap.test for gap in entry.gaps)):
            if test_id in named:
                found.append(f"{name}: {test_id} is named twice (also by {named[test_id]})")
                continue
            named[test_id] = name
            found += _test_problems(name, test_id, results, root)
        for gap in entry.gaps:
            if not ISSUE.fullmatch(gap.issue):
                found.append(f"{name}: the gap {gap.test} has no Linear issue")
            elif f"Gap_{gap.issue.replace('-', '')}_" not in gap.test:
                found.append(f"{name}: the gap test {gap.test} does not carry its issue {gap.issue} in its name")
    return found


def failures(raw: dict) -> list[str]:
    """A readable line for each test in the results that did not pass."""
    lines = []
    for suite_id, result in sorted(raw.items()) if isinstance(raw, dict) else ():
        for signature, test in sorted((result.get("test_results") or {}).items()):
            if test.get("status") in ("Success", "Skipped"):
                continue
            lines.append(f"FAIL {suite_id} {signature}: {test.get('reason')}")
            if test.get("counterexample"):
                lines.append(f"     counterexample: {json.dumps(test['counterexample'])[:400]}")
            for log in test.get("decoded_logs") or []:
                lines.append(f"     {log}")
    return lines


def main() -> None:
    raw = json.loads(pathlib.Path(sys.argv[1]).read_text())
    for line in failures(raw):
        print(line, file=sys.stderr)
    found = problems(raw) + gas_rows.state_problems()
    for problem in found:
        print(f"registry: {problem}", file=sys.stderr)
    tested = [name for name, entry in SUBSIDIES.items() if isinstance(entry, Tested)]
    print(f"registry: {len(tested)} tested ({', '.join(tested)}), {len(SUBSIDIES) - len(tested)} exempt")
    sys.exit(1 if found else 0)


if __name__ == "__main__":
    main()
