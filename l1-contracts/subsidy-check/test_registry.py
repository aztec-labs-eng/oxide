"""Tests of registry.py: the shapes of subsidy that discovery must find, and the evidence it must refuse.

The evidence cases run on fixtures/forge-results.json, which a real `forge test --json` run wrote, with only the fields
that the registry reads. A refusal test asserts that the registry refuses, and that a problem names what it refuses.

Run: python3 -I test_registry.py (check.sh runs it).
"""

import contextlib
import copy
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import registry  # noqa: E402
from registry import Exempt, Gap, Tested  # noqa: E402

PRICED = "contract DepositSubsidy { function price() internal view returns (uint256) { return tx.gasprice; } }"
FEE_MATH = "library FeeMath { function price() internal view returns (uint256) { return block.basefee; } }"
FIXTURE = json.loads((HERE / "fixtures" / "forge-results.json").read_text())
SUITE = "test/subsidy-check/tmpfixture/FixtureSubsidy.t.sol:FixtureSubsidyTest"
FIXTURE_SOURCE = """import {FixtureHelpers} from "@test/subsidy-check/tmpfixture/FixtureHelpers.sol";
contract FixtureSubsidyTest is FixtureHelpers {
  modifier large(uint256 _x) { vm.assume(_x > 1); _; }
  function testFuzz_GivenAFuzzTest_ThenItRuns(uint256 _x) external pure { assertLe(_small(_x), 10, "b"); }
  function testFuzz_GivenAFuzzTest_ThenItAssumes(uint256 _x) external pure { vm.assume(_x > 1); }
  function testFuzz_GivenAFuzzTest_ThenItReturns(uint256 _x) external pure { if (_x > 1) { return; } }
  function testFuzz_GivenAFuzzTest_ThenItAssumesInAHelper(uint256 _x) external pure { _large(_x); }
  function testFuzz_GivenAFuzzTest_ThenItAssumesInAModifier(uint256 _x) external pure large(_x) {}
  function testFuzz_GivenAFuzzTest_ThenItAssumesWithForgeStd(address _a) external pure { assumeNotZeroAddress(_a); }
  function testFuzz_GivenAnyCaller_ThenOnlyARelayerTransactionDrawsFromThePot(uint256 _x) external pure { _small(_x); }
  function testFuzz_GivenAnyFeedRound_ThenThePriceIsReadOnlyWhileItIsFreshAndNotNegative(uint256 _x) external pure {
    _small(_x);
  }
}
"""
FIXTURE_HELPERS = """contract FixtureHelpers {
  function _small(uint256 _x) internal pure returns (uint256) { return bound(_x, 0, 10); }
  function _large(uint256 _x) internal pure returns (uint256) { return _atLeast(_x, 2); }
  function _atLeast(uint256 _x, uint256 _min) internal pure returns (uint256) { vm.assume(_x >= _min); return _x; }
}
"""


def discover(**files: str) -> dict:
    with tempfile.TemporaryDirectory() as src:
        for name, code in files.items():
            (pathlib.Path(src) / f"{name}.sol").write_text(code)
        return registry.subsidy_contracts(pathlib.Path(src))


def hashes(**files: str) -> dict:
    with tempfile.TemporaryDirectory() as src:
        for name, code in files.items():
            (pathlib.Path(src) / f"{name}.sol").write_text(code)
        return registry.source_hashes(pathlib.Path(src))


def test(function: str) -> str:
    return f"{SUITE}.{function}"


def assert_refused(case: unittest.TestCase, found: list[str], *names: str) -> None:
    """The registry refuses: it reports a problem, and a problem names each of `names`."""
    case.assertTrue(found, "the registry accepts it")
    for name in names:
        case.assertTrue(any(name in problem for problem in found), f"no problem names {name}: {found}")


class Discovery(unittest.TestCase):
    def test_a_subclass_with_another_name_is_a_subsidy(self):
        self.assertIn("Reward", discover(a=PRICED, b="contract Reward is DepositSubsidy {}"))

    def test_a_subclass_through_an_import_alias_is_a_subsidy(self):
        found = discover(a=PRICED, b='import {DepositSubsidy as Base} from "./a.sol";\ncontract Renamed is Base {}')
        self.assertIn("Renamed", found)

    def test_an_import_alias_means_only_what_its_own_file_imports(self):
        found = discover(
            a=PRICED,
            b='import {DepositSubsidy as Base} from "./a.sol";\ncontract Renamed is Base {}',
            c="contract Helper {}",
            d='import {Helper as Base} from "./c.sol";\ncontract Plain is Base {}',
        )
        self.assertIn("Renamed", found)
        self.assertNotIn("Plain", found)

    def test_a_subclass_with_constructor_arguments_is_a_subsidy(self):
        self.assertIn("Pays", discover(a=PRICED, b="contract Pays is Ownable(msg.sender), DepositSubsidy { }"))

    def test_an_assembly_read_of_the_gas_price_is_a_subsidy(self):
        found = discover(
            a="contract Payer { function f() external view returns (uint256 p) { assembly { p := gasprice() } } }"
        )
        self.assertIn("Payer", found)

    def test_a_library_that_reads_the_base_fee_and_its_callers_are_subsidies(self):
        found = discover(
            a=FEE_MATH,
            b="contract Pays { function f() external view returns (uint256) { return FeeMath.price(); } }",
        )
        self.assertIn("FeeMath", found)
        self.assertIn("Pays", found)

    def test_a_library_called_through_an_import_alias_is_a_subsidy(self):
        found = discover(
            a=FEE_MATH,
            b='import {FeeMath as FM} from "./a.sol";\n'
            "contract Pays { function f() external view returns (uint256) { return FM.price(); } }",
        )
        self.assertIn("Pays", found)

    def test_a_contract_that_attaches_a_subsidy_library_with_using_is_a_subsidy(self):
        library = (
            "library FeeMath { function price(uint256 g) internal view returns (uint256) { return g * tx.gasprice; } }"
        )
        found = discover(
            a=library,
            b="contract Pays { using FeeMath for uint256; function f(uint256 g) external view returns (uint256) "
            "{ return g.price(); } }",
            c="using FeeMath for uint256;\ncontract FilePays { function f(uint256 g) external view returns (uint256) "
            "{ return g.price(); } }",
            d="library Other { function twice(uint256 x) internal pure returns (uint256) { return 2 * x; } }\n"
            "contract Plain { using Other for uint256; function f(uint256 x) external pure returns (uint256) "
            "{ return x.twice(); } }",
        )
        self.assertIn("Pays", found)
        self.assertIn("FilePays", found)
        self.assertNotIn("Plain", found)

    def test_comments_and_strings_do_not_count(self):
        found = discover(a='contract Quiet {\n  // tx.gasprice\n  /* block.basefee */\n  string s = "gasprice()";\n}')
        self.assertNotIn("Quiet", found)

    def test_a_subsidy_whose_name_another_contract_has_is_refused(self):
        with tempfile.TemporaryDirectory() as root:
            src = pathlib.Path(root)
            for path in ("a", "b"):
                (src / path).mkdir()
            (src / "a/ProverSubsidy.sol").write_text(PRICED.replace("DepositSubsidy", "ProverSubsidy"))
            (src / "b/ProverSubsidy.sol").write_text("contract ProverSubsidy {}")
            contracts = registry.subsidy_contracts(src)
            found = registry.name_clashes(contracts, src)
            assert_refused(self, found, "ProverSubsidy", "a/ProverSubsidy.sol", "b/ProverSubsidy.sol")
            (src / "b/ProverSubsidy.sol").write_text("contract Other {}")
            self.assertEqual(registry.name_clashes(contracts, src), [])

    def test_an_interface_is_not_a_subsidy(self):
        found = discover(a="interface IProverSubsidy { function pay() external; }")
        self.assertEqual(found, {})


def readers(**files: str) -> frozenset:
    with tempfile.TemporaryDirectory() as src:
        for name, code in files.items():
            (pathlib.Path(src) / f"{name}.sol").write_text(code)
        return registry.feed_readers(pathlib.Path(src))


FEED_READ = (
    "contract DepositSubsidy { function price() internal view returns (int256 a) { (, a,,,) = FEED.latestRoundData(); "
    "} }"
)
FEED_LIB = (
    "library FeedLib { function read(address f) internal view returns (int256 a) { (, a,,,) = "
    "AggregatorV3Interface(f).latestRoundData(); } }"
)


class FeedReaders(unittest.TestCase):
    def test_a_contract_that_reads_a_feed_its_subclass_and_a_caller_of_a_feed_library_read_a_feed(self):
        found = readers(
            a=FEED_READ,
            b="contract Reward is DepositSubsidy {}",
            c=FEED_LIB,
            d="contract Pays { function f(address x) external view returns (int256) { return FeedLib.read(x); } }",
            e="contract Plain { function f() external pure returns (uint256) { return 1; } }",
            f='contract Quiet {\n  // FEED.latestRoundData()\n  string s = "latestRoundData()";\n}',
        )
        self.assertEqual(found, frozenset({"DepositSubsidy", "Reward", "FeedLib", "Pays"}))

    def test_an_interface_that_declares_latest_round_data_does_not_read_a_feed(self):
        self.assertEqual(readers(a="interface AggregatorV3Interface { function latestRoundData() external view; }"), set())


class Evidence(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        path = pathlib.Path(self.root.name) / "test/subsidy-check/tmpfixture/FixtureSubsidy.t.sol"
        path.parent.mkdir(parents=True)
        path.write_text(FIXTURE_SOURCE)
        (path.parent / "FixtureHelpers.sol").write_text(FIXTURE_HELPERS)

    def tearDown(self):
        self.root.cleanup()

    def problems(
        self,
        entry,
        raw=None,
        name="FixtureSubsidy",
        readers=frozenset(),
        no_price_feed=None,
    ):
        raw = FIXTURE if raw is None else raw
        return registry.problems(
            raw,
            {name: "test"},
            {name: entry},
            pathlib.Path(self.root.name),
            {},
            readers=readers,
            no_price_feed={} if no_price_feed is None else no_price_feed,
        )

    def test_an_entry_with_passing_evidence_is_accepted(self):
        entry = Tested(
            (test("test_GivenAUnitTest_ThenItPasses"), test("testFuzz_GivenAFuzzTest_ThenItRuns")),
            (Gap("OX-1", f"{SUITE}.test_GivenAUnitTest_ThenItPasses_Gap_OX1_"),),
        )
        raw = copy.deepcopy(FIXTURE)
        tests = raw[SUITE]["test_results"]
        tests["test_GivenAUnitTest_ThenItPasses_Gap_OX1_()"] = tests["test_GivenAUnitTest_ThenItPasses()"]
        self.assertEqual(self.problems(entry, raw), [])

    def test_results_that_also_hold_other_suites_are_accepted(self):
        raw = copy.deepcopy(FIXTURE)
        failing = FIXTURE[SUITE]["test_results"]["test_GivenAUnitTest_ThenItFails()"]
        raw["test/periphery/Other.t.sol:OtherTest"] = {"test_results": {"test_Other()": failing}}
        self.assertEqual(self.problems(Tested((test("test_GivenAUnitTest_ThenItPasses"),)), raw), [])

    def test_an_entry_with_no_evidence_is_refused(self):
        assert_refused(self, self.problems(Tested(())), "FixtureSubsidy")

    def test_an_exempt_entry_needs_no_evidence(self):
        self.assertEqual(self.problems(Exempt("a reason")), [])

    def test_a_failing_test_is_refused(self):
        failing = test("test_GivenAUnitTest_ThenItFails")
        assert_refused(self, self.problems(Tested((failing,))), failing)

    def test_a_fuzz_test_with_a_counterexample_is_refused(self):
        failing = test("testFuzz_GivenAFuzzTest_ThenItFindsACounterexample")
        assert_refused(self, self.problems(Tested((failing,))), failing)

    def test_a_skipped_test_is_refused(self):
        skipped = test("test_GivenASkippedTest_ThenItSkips")
        assert_refused(self, self.problems(Tested((skipped,))), skipped)

    def test_a_missing_test_is_refused(self):
        missing = test("test_GivenNothing_ThenNothing")
        assert_refused(self, self.problems(Tested((missing,))), missing)

    def test_a_fuzz_test_with_no_runs_is_refused(self):
        raw = copy.deepcopy(FIXTURE)
        raw[SUITE]["test_results"]["testFuzz_GivenAFuzzTest_ThenItRuns(uint256)"]["kind"]["Fuzz"]["runs"] = 0
        fuzz = test("testFuzz_GivenAFuzzTest_ThenItRuns")
        assert_refused(self, self.problems(Tested((fuzz,)), raw), fuzz)

    def test_a_fuzz_test_that_assumes_or_returns_early_is_refused(self):
        raw = copy.deepcopy(FIXTURE)
        tests = raw[SUITE]["test_results"]
        runs = tests["testFuzz_GivenAFuzzTest_ThenItRuns(uint256)"]
        for name in ("Assumes", "Returns", "AssumesInAHelper", "AssumesInAModifier", "AssumesWithForgeStd"):
            tests[f"testFuzz_GivenAFuzzTest_ThenIt{name}(uint256)"] = runs
            fuzz = test(f"testFuzz_GivenAFuzzTest_ThenIt{name}")
            assert_refused(self, self.problems(Tested((fuzz,)), raw), fuzz)

    def test_a_malformed_result_is_refused(self):
        raw = copy.deepcopy(FIXTURE)
        del raw[SUITE]["test_results"]["test_GivenAUnitTest_ThenItPasses()"]["status"]
        assert_refused(self, self.problems(Tested((test("test_GivenAUnitTest_ThenItPasses"),)), raw), SUITE)
        assert_refused(self, self.problems(Exempt("r"), {SUITE: {}}), SUITE)
        assert_refused(self, self.problems(Exempt("r"), []))

    def test_a_results_file_that_is_missing_or_not_json_is_refused(self):
        bad = pathlib.Path(self.root.name) / "results.json"
        bad.write_text("{")
        for path in (bad, pathlib.Path(self.root.name) / "missing.json"):
            run = subprocess.run(
                [sys.executable, "-I", str(HERE / "registry.py"), str(path)], capture_output=True, text=True
            )
            self.assertNotEqual(run.returncode, 0)
            self.assertIn(str(path), run.stderr)

    def test_a_test_named_twice_is_refused(self):
        twice = test("test_GivenAUnitTest_ThenItPasses")
        assert_refused(self, self.problems(Tested((twice, twice))), twice)

    def test_a_test_of_another_subsidy_is_refused(self):
        passing = test("test_GivenAUnitTest_ThenItPasses")
        assert_refused(self, self.problems(Tested((passing,)), name="OtherSubsidy"), passing)

    def test_a_test_outside_the_subsidy_tests_is_refused(self):
        raw = {"test/periphery/Other.t.sol:FixtureSubsidyTest": FIXTURE[SUITE]}
        outside = "test/periphery/Other.t.sol:FixtureSubsidyTest.test_GivenAUnitTest_ThenItPasses"
        assert_refused(self, self.problems(Tested((outside,)), raw), outside)

    def test_a_gap_needs_a_linear_issue_in_its_test_name(self):
        passing = test("test_GivenAUnitTest_ThenItPasses")
        assert_refused(self, self.problems(Tested((), (Gap("", passing),))), passing)
        assert_refused(self, self.problems(Tested((), (Gap("OX-1", passing),))), passing)

    def test_an_exemption_with_no_reason_is_refused(self):
        assert_refused(self, self.problems(Exempt("  ")), "FixtureSubsidy")

    def test_an_exemption_whose_source_changed_is_refused(self):
        def found(source):
            entries = {"FixtureSubsidy": Exempt("a reason", source)}
            sources = {"FixtureSubsidy": "abc123abc123"}
            root = pathlib.Path(self.root.name)
            return registry.problems(
                FIXTURE, {"FixtureSubsidy": "test"}, entries, root, sources, no_price_feed={}
            )

        self.assertEqual(found("abc123abc123"), [])
        assert_refused(self, found("000000000000"), "FixtureSubsidy", "abc123abc123")

    def test_a_change_to_the_imports_the_bases_or_an_inherited_contract_changes_the_source_hash(self):
        base = "contract Base { function f() internal {} }"
        child = 'import {Base} from "./a.sol";\nimport {Ownable} from "@oz/access/Ownable.sol";\n'
        exempt = "contract ProverSubsidy is Base, Ownable { function pay() external {} }"
        before = hashes(a=base, b=child + exempt)["ProverSubsidy"]
        changed = {
            "an import": hashes(a=base, b=child.replace("@oz/", "@openzeppelin/contracts/") + exempt),
            "a base": hashes(a=base, b=child + exempt.replace("Base, Ownable", "Ownable")),
            "an inherited contract": hashes(a=base.replace("{}", "{ revert(); }"), b=child + exempt),
        }
        for what, found in changed.items():
            self.assertNotEqual(found["ProverSubsidy"], before, f"a change to {what} keeps the source hash")

    def test_a_format_change_keeps_the_source_hash(self):
        self.assertEqual(registry.source_hash("a  b\n\tc"), registry.source_hash("a b c"))
        self.assertNotEqual(registry.source_hash("a b c"), registry.source_hash("a b d"))

    def price_feed_results(self):
        raw = copy.deepcopy(FIXTURE)
        tests = raw[SUITE]["test_results"]
        fuzz, *fixed = registry.PRICE_FEED
        tests[f"{fuzz}(uint256)"] = tests["testFuzz_GivenAFuzzTest_ThenItRuns(uint256)"]
        for function in fixed:
            tests[f"{function}()"] = tests["test_GivenAUnitTest_ThenItPasses()"]
        return raw

    def test_a_feed_reader_with_the_price_feed_tests_is_accepted(self):
        entry = Tested(tuple(test(function) for function in registry.PRICE_FEED))
        readers = frozenset({"FixtureSubsidy"})
        self.assertEqual(self.problems(entry, self.price_feed_results(), readers=readers), [])

    def test_a_feed_reader_without_a_price_feed_test_is_refused(self):
        raw = self.price_feed_results()
        readers = frozenset({"FixtureSubsidy"})
        for missing in registry.PRICE_FEED:
            entry = Tested(tuple(test(function) for function in registry.PRICE_FEED if function != missing))
            assert_refused(self, self.problems(entry, raw, readers=readers), "FixtureSubsidy", missing)

    def test_a_subsidy_that_reads_no_feed_needs_no_price_feed_tests(self):
        self.assertEqual(self.problems(Tested((test("test_GivenAUnitTest_ThenItPasses"),))), [])

    def test_a_feed_reader_without_price_feed_tests_needs_a_reason_with_its_issue(self):
        passing = Tested((test("test_GivenAUnitTest_ThenItPasses"),))
        readers = frozenset({"FixtureSubsidy"})
        found = self.problems(passing, readers=readers, no_price_feed={"FixtureSubsidy": "r OX-1"})
        self.assertEqual(found, [])
        for reason in ("  ", "a reason with no issue"):
            found = self.problems(passing, readers=readers, no_price_feed={"FixtureSubsidy": reason})
            assert_refused(self, found, "FixtureSubsidy")
        found = self.problems(passing, readers=readers, no_price_feed={"FixtureSubsidy": "r OX-1", "GoneSubsidy": "r OX-1"})
        assert_refused(self, found, "GoneSubsidy")
        found = self.problems(passing, no_price_feed={"FixtureSubsidy": "r OX-1"})
        assert_refused(self, found, "FixtureSubsidy", "NO_PRICE_FEED_TESTS")
        found = self.problems(Exempt("r"), readers=readers, no_price_feed={"FixtureSubsidy": "r OX-1"})
        assert_refused(self, found, "FixtureSubsidy")

    def test_a_stale_entry_is_refused(self):
        found = registry.problems(FIXTURE, {}, {"GoneSubsidy": Exempt("r")}, pathlib.Path(self.root.name))
        assert_refused(self, found, "GoneSubsidy")

    def test_a_subsidy_with_no_entry_is_refused(self):
        found = registry.problems(FIXTURE, {"NewSubsidy": "test"}, {}, pathlib.Path(self.root.name))
        assert_refused(self, found, "NewSubsidy")


class Location(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.root.name)

    def tearDown(self):
        self.root.cleanup()

    def write(self, *paths):
        for path in paths:
            (self.path / path).parent.mkdir(parents=True, exist_ok=True)
            (self.path / path).write_text("contract C {}")

    def test_a_nested_file_in_the_check_is_a_subsidy_test_and_a_file_outside_is_not(self):
        self.assertTrue(registry.in_evidence("test/subsidy-check/subsidies/DepositSubsidy.quote.t.sol", {}))
        self.assertFalse(registry.in_evidence("test/periphery/DepositSubsidy.t.sol", {}))
        self.assertTrue(registry.in_evidence("test/periphery/DepositSubsidy.t.sol", {"test/periphery/DepositSubsidy.t.sol": "r"}))

    def test_a_subsidy_test_file_outside_the_check_is_refused(self):
        self.write("test/subsidy-check/subsidies/NewSubsidy.t.sol", "test/periphery/NewSubsidy.t.sol", "test/periphery/Other.t.sol")
        found = registry.location_problems(self.path, {})
        assert_refused(self, found, "test/periphery/NewSubsidy.t.sol")
        self.assertEqual(len(found), 1, found)

    def test_a_file_that_is_allowed_by_name_is_accepted(self):
        self.write("test/periphery/NewSubsidy.t.sol")
        self.assertEqual(registry.location_problems(self.path, {"test/periphery/NewSubsidy.t.sol": "a reason"}), [])

    def test_an_allowance_that_is_stale_or_has_no_reason_is_refused(self):
        self.write("test/periphery/NewSubsidy.t.sol")
        assert_refused(self, registry.location_problems(self.path, {"test/periphery/NewSubsidy.t.sol": " "}), "NewSubsidy")
        found = registry.location_problems(self.path, {"test/periphery/NewSubsidy.t.sol": "r", "test/periphery/GoneSubsidy.t.sol": "r"})
        assert_refused(self, found, "test/periphery/GoneSubsidy.t.sol")


class Inventory(unittest.TestCase):
    PATH = "test/subsidy-check/subsidies/FixtureSubsidy.t.sol"

    def entries(self, *tests):
        return {"FixtureSubsidy": Tested(tuple(f"{self.PATH}:{t}" for t in tests))}

    def test_an_inventory_that_the_entries_name_is_accepted(self):
        inventory = {self.PATH: {"FixtureSubsidyTest": ["test_A", "test_B"]}, "test/periphery/Other.t.sol": {"O": ["test_C"]}}
        entries = self.entries("FixtureSubsidyTest.test_A", "FixtureSubsidyTest.test_B")
        self.assertEqual(registry.inventory_problems(inventory, entries), [])

    def test_a_test_in_the_check_that_no_entry_names_is_refused(self):
        inventory = {self.PATH: {"FixtureSubsidyTest": ["test_A", "test_B"]}}
        found = registry.inventory_problems(inventory, self.entries("FixtureSubsidyTest.test_A"))
        assert_refused(self, found, f"{self.PATH}:FixtureSubsidyTest.test_B")

    def test_a_test_with_the_name_of_a_named_test_in_another_contract_is_refused(self):
        inventory = {self.PATH: {"FixtureSubsidyTest": ["test_A"], "FixtureSubsidyOtherTest": ["test_A"]}}
        found = registry.inventory_problems(inventory, self.entries("FixtureSubsidyTest.test_A"))
        assert_refused(self, found, f"{self.PATH}:FixtureSubsidyOtherTest.test_A")

    def test_the_tests_of_an_abstract_contract_are_named_in_the_contracts_that_inherit_it(self):
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root) / "test/subsidy-check/subsidies/Base.sol"
            path.parent.mkdir(parents=True)
            path.write_text("abstract contract FixtureSubsidyBase { function test_A() external {} }")
            inventory = {"test/subsidy-check/subsidies/Base.sol": {"FixtureSubsidyBase": ["test_A"]}}
            self.assertEqual(registry.inventory_problems(inventory, {}, pathlib.Path(root)), [])
            path.write_text("contract FixtureSubsidyBase { function test_A() external {} }")
            assert_refused(self, registry.inventory_problems(inventory, {}, pathlib.Path(root)), "FixtureSubsidyBase")

    def test_a_malformed_inventory_is_refused(self):
        assert_refused(self, registry.inventory_problems([], {}))
        assert_refused(self, registry.inventory_problems({self.PATH: []}, {}), self.PATH)
        assert_refused(self, registry.inventory_problems({self.PATH: {"FixtureSubsidyTest": None}}, {}), self.PATH)
        assert_refused(self, registry.inventory_problems({self.PATH: {"FixtureSubsidyTest": [1]}}, {}), self.PATH)




OUTSIDE_SUITE = "test/subsidy-check/OutsideSubsidy.t.sol:OutsideSubsidyTest"
OUTSIDE_FUZZ = f"{OUTSIDE_SUITE}.testFuzz_GivenAFuzzTest_ThenItRuns"
ALLOWED_SUITE = "test/periphery/OutsideSubsidy.t.sol:OutsideSubsidyAllowedTest"
ALLOWED_TEST = f"{ALLOWED_SUITE}.test_GivenAnAllowedFile_ThenItPasses"


class OutsideProject(unittest.TestCase):
    """A check outside l1-contracts runs the registry on its own forge project, with its own entries, allowed files
    and rules."""

    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.root.name)
        self.write("foundry.toml", '[profile.default]\nremappings = ["@helpers/=test/helpers/"]\n')
        self.write(
            "src/OutsideSubsidy.sol",
            "contract OutsideSubsidy { function p() internal view returns (uint256) { return tx.gasprice; } }",
        )
        self.write(
            "test/subsidy-check/OutsideSubsidy.t.sol",
            'import {Helpers} from "@helpers/Helpers.sol";\ncontract OutsideSubsidyTest is Helpers {\n'
            "  function testFuzz_GivenAFuzzTest_ThenItRuns(uint256 _x) external pure { _small(_x); }\n}\n",
        )
        self.helpers("")

    def tearDown(self):
        self.root.cleanup()

    def write(self, path, code):
        (self.path / path).parent.mkdir(parents=True, exist_ok=True)
        (self.path / path).write_text(code)

    def helpers(self, statement):
        self.write(
            "test/helpers/Helpers.sol",
            "contract Helpers {\n  function _small(uint256 _x) internal pure returns (uint256) { "
            + statement
            + " return _x; }\n}\n",
        )

    def results(self):
        tests = FIXTURE[SUITE]["test_results"]
        return {
            OUTSIDE_SUITE: {
                "test_results": {
                    "testFuzz_GivenAFuzzTest_ThenItRuns(uint256)": tests["testFuzz_GivenAFuzzTest_ThenItRuns(uint256)"]
                }
            },
            ALLOWED_SUITE: {
                "test_results": {"test_GivenAnAllowedFile_ThenItPasses()": tests["test_GivenAUnitTest_ThenItPasses()"]}
            },
        }

    def problems(self, entries=None, allowed_outside=None, rules=()):
        return registry.problems(
            self.results(),
            entries={"OutsideSubsidy": Tested((OUTSIDE_FUZZ,))} if entries is None else entries,
            root=self.path,
            no_price_feed={},
            allowed_outside={} if allowed_outside is None else allowed_outside,
            rules=rules,
        )

    def test_a_project_resolves_its_imports_with_the_remappings_of_its_own_foundry_toml(self):
        importer = self.path / "test/subsidy-check/OutsideSubsidy.t.sol"
        self.assertEqual(
            registry.resolve("@helpers/Helpers.sol", importer, self.path), self.path / "test/helpers/Helpers.sol"
        )
        self.assertEqual(self.problems(), [])
        self.helpers("vm.assume(_x > 1);")
        assert_refused(self, self.problems(), OUTSIDE_FUZZ, "vm.assume")

    def test_a_project_without_a_foundry_toml_takes_the_remappings_of_l1_contracts(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertEqual(registry.remappings(pathlib.Path(root)), registry.remappings())

    def test_the_entries_of_the_caller_name_the_subsidies_of_its_project(self):
        assert_refused(self, self.problems(entries={}), "OutsideSubsidy")
        assert_refused(self, self.problems(entries=registry.SUBSIDIES), "ProverSubsidy", "OutsideSubsidy")

    def test_a_file_that_the_caller_allows_outside_the_subsidy_tests_is_a_subsidy_test(self):
        self.write(
            "test/periphery/OutsideSubsidy.t.sol",
            "contract OutsideSubsidyAllowedTest { function test_GivenAnAllowedFile_ThenItPasses() external {} }",
        )
        entries = {"OutsideSubsidy": Tested((OUTSIDE_FUZZ, ALLOWED_TEST))}
        assert_refused(self, self.problems(entries), "test/periphery/OutsideSubsidy.t.sol", ALLOWED_TEST)
        self.assertEqual(self.problems(entries, {"test/periphery/OutsideSubsidy.t.sol": "a reason"}), [])

    def test_a_rule_of_the_caller_gets_the_entries_and_adds_its_problems(self):
        seen = []

        def rule(entries):
            seen.append(entries)
            return ["OutsideSubsidy: breaks a rule of the caller"]

        entries = {"OutsideSubsidy": Tested((OUTSIDE_FUZZ,))}
        self.assertEqual(self.problems(entries, rules=(rule,)), ["OutsideSubsidy: breaks a rule of the caller"])
        self.assertEqual(seen, [entries])

    def test_forge_match_names_the_subsidy_tests_and_each_allowed_file(self):
        found = registry.forge_match({"test/b/BSubsidy.t.sol": "r", "test/a/ASubsidy.t.sol": "r"})
        self.assertEqual(found, "{test/subsidy-check/**,test/a/ASubsidy.t.sol,test/b/BSubsidy.t.sol}")
        self.assertEqual(registry.FORGE_MATCH, registry.forge_match(registry.ALLOWED_OUTSIDE))

    def main(self, *rules):
        results = self.path / "results.json"
        results.write_text(json.dumps(self.results()))
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "argv", ["registry.py", str(results)]):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as end:
                registry.main(
                    entries={"OutsideSubsidy": Tested((OUTSIDE_FUZZ,))},
                    root=self.path,
                    allowed_outside={},
                    no_price_feed={},
                    rules=rules,
                )
        return end.exception.code, out.getvalue(), err.getvalue()

    def test_main_checks_the_project_with_the_registry_of_the_caller(self):
        code, out, err = self.main()
        self.assertEqual((code, err), (0, ""))
        self.assertIn("registry: 1 tested (OutsideSubsidy), 0 exempt", out)
        code, _, err = self.main(lambda entries: ["a rule of the caller"])
        self.assertEqual(code, 1)
        self.assertIn("registry: a rule of the caller", err)

    def test_check_sh_runs_the_forge_project_registry_and_tests_that_the_caller_names(self):
        log = self.path / "log"
        forge = self.path / "forge"
        forge.write_text('#!/usr/bin/env bash\necho "$PWD $*" >> "$FORGE_LOG"\necho "{}"\n')
        forge.chmod(0o755)
        script = self.path / "registry.py"
        script.write_text(
            'import os, sys\nFORGE_MATCH = "{test/subsidy-check/**}"\nif __name__ == "__main__":\n'
            '    open(os.environ["FORGE_LOG"], "a").write(" ".join(["registry", *sys.argv[2:3]]) + "\\n")\n'
        )
        tests = self.path / "tests.py"
        tests.write_text('import os\nopen(os.environ["FORGE_LOG"], "a").write("tests\\n")\n')
        env = {
            **os.environ,
            "FORGE": str(forge),
            "FORGE_LOG": str(log),
            "SUBSIDY_CHECK_ROOT": str(self.path),
            "SUBSIDY_CHECK_REGISTRY": str(script),
            "SUBSIDY_CHECK_TESTS": str(tests),
        }
        run = subprocess.run([str(HERE / "check.sh")], env=env, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertEqual(
            log.read_text().splitlines(),
            [
                "tests",
                f"{self.path} test --json --match-path {{test/subsidy-check/**}}",
                f"{self.path} test --list --json --match-path {{test/subsidy-check/**}}",
                "registry --inventory",
            ],
        )

if __name__ == "__main__":
    unittest.main()
