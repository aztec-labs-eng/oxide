"""Tests of registry.py: the shapes of subsidy that discovery must find, and the evidence it must refuse.

The evidence cases run on fixtures/forge-results.json, which a real `forge test --json` run wrote, with only the fields
that the registry reads.

Run: python3 -I test_registry.py (check.sh runs it).
"""

import copy
import json
import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import gas_rows  # noqa: E402
import registry  # noqa: E402
from registry import Exempt, Gap, Tested  # noqa: E402

PRICED = "contract DepositSubsidy { function price() internal view returns (uint256) { return tx.gasprice; } }"
FIXTURE = json.loads((HERE / "fixtures" / "forge-results.json").read_text())
SUITE = "test/periphery/tmpfixture/FixtureSubsidy.t.sol:FixtureSubsidyTest"
FIXTURE_SOURCE = """contract FixtureSubsidyTest {
  function testFuzz_GivenAFuzzTest_ThenItRuns(uint256 _x) external pure { assertLe(bound(_x, 0, 10), 10, "b"); }
  function testFuzz_GivenAFuzzTest_ThenItAssumes(uint256 _x) external pure { vm.assume(_x > 1); }
  function testFuzz_GivenAFuzzTest_ThenItReturns(uint256 _x) external pure { if (_x > 1) { return; } }
}
"""


def discover(**files: str) -> dict:
    with tempfile.TemporaryDirectory() as src:
        for name, code in files.items():
            (pathlib.Path(src) / f"{name}.sol").write_text(code)
        return registry.subsidy_contracts(pathlib.Path(src))


def test(function: str) -> str:
    return f"{SUITE}.{function}"


class Discovery(unittest.TestCase):
    def test_a_subclass_with_another_name_is_a_subsidy(self):
        found = discover(a=PRICED, b="contract Reward is DepositSubsidy {}")
        self.assertEqual(found["Reward"], "it inherits DepositSubsidy")

    def test_a_subclass_through_an_import_alias_is_a_subsidy(self):
        found = discover(a=PRICED, b='import {DepositSubsidy as Base} from "./a.sol";\ncontract Renamed is Base {}')
        self.assertIn("Renamed", found)

    def test_a_subclass_with_constructor_arguments_is_a_subsidy(self):
        found = discover(a=PRICED, b="contract Pays is Ownable(msg.sender), DepositSubsidy { }")
        self.assertIn("Pays", found)

    def test_an_assembly_read_of_the_gas_price_is_a_subsidy(self):
        found = discover(
            a="contract Payer { function f() external view returns (uint256 p) { assembly { p := gasprice() } } }"
        )
        self.assertEqual(found["Payer"], "it reads the gas price")

    def test_a_library_that_reads_the_base_fee_and_its_callers_are_subsidies(self):
        found = discover(
            a="library FeeMath { function price() internal view returns (uint256) { return block.basefee; } }",
            b="contract Pays { function f() external view returns (uint256) { return FeeMath.price(); } }",
        )
        self.assertIn("FeeMath", found)
        self.assertEqual(found["Pays"], "it calls the library FeeMath")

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
        self.assertEqual(found["Pays"], "it calls the library FeeMath")
        self.assertEqual(found["FilePays"], "it calls the library FeeMath")
        self.assertNotIn("Plain", found)

    def test_comments_and_strings_do_not_count(self):
        found = discover(a='contract Quiet {\n  // tx.gasprice\n  /* block.basefee */\n  string s = "gasprice()";\n}')
        self.assertNotIn("Quiet", found)

    def test_an_interface_is_not_a_subsidy(self):
        found = discover(a="interface IProverSubsidy { function pay() external; }")
        self.assertEqual(found, {})

    def test_the_repository_has_an_entry_for_each_subsidy(self):
        self.assertEqual(registry.subsidy_contracts().keys(), registry.SUBSIDIES.keys())


class Evidence(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        path = pathlib.Path(self.root.name) / "test/periphery/tmpfixture/FixtureSubsidy.t.sol"
        path.parent.mkdir(parents=True)
        path.write_text(FIXTURE_SOURCE)

    def tearDown(self):
        self.root.cleanup()

    def problems(self, entry, raw=None, name="FixtureSubsidy"):
        raw = FIXTURE if raw is None else raw
        return registry.problems(raw, {name: "test"}, {name: entry}, pathlib.Path(self.root.name))

    def test_an_entry_with_passing_evidence_is_accepted(self):
        entry = Tested(
            (test("test_GivenAUnitTest_ThenItPasses"), test("testFuzz_GivenAFuzzTest_ThenItRuns")),
            (Gap("OX-1", f"{SUITE}.test_GivenAUnitTest_ThenItPasses_Gap_OX1_"),),
        )
        raw = copy.deepcopy(FIXTURE)
        tests = raw[SUITE]["test_results"]
        tests["test_GivenAUnitTest_ThenItPasses_Gap_OX1_()"] = tests["test_GivenAUnitTest_ThenItPasses()"]
        self.assertEqual(self.problems(entry, raw), [])

    def test_an_entry_with_no_evidence_is_refused(self):
        self.assertIn("FixtureSubsidy: names no test", self.problems(Tested(())))

    def test_an_exempt_entry_needs_no_evidence(self):
        self.assertEqual(self.problems(Exempt("a reason")), [])

    def test_a_failing_test_is_refused(self):
        found = self.problems(Tested((test("test_GivenAUnitTest_ThenItFails"),)))
        self.assertTrue(any("did not pass (Failure: one is not two: 1 != 2)" in p for p in found), found)

    def test_a_fuzz_test_with_a_counterexample_is_refused(self):
        found = self.problems(Tested((test("testFuzz_GivenAFuzzTest_ThenItFindsACounterexample"),)))
        self.assertTrue(any("did not pass (Failure: ten is found" in p for p in found), found)

    def test_a_skipped_test_is_refused(self):
        found = self.problems(Tested((test("test_GivenASkippedTest_ThenItSkips"),)))
        self.assertIn(f"FixtureSubsidy: {test('test_GivenASkippedTest_ThenItSkips')} was skipped", found)

    def test_a_missing_test_is_refused(self):
        found = self.problems(Tested((test("test_GivenNothing_ThenNothing"),)))
        self.assertIn(f"FixtureSubsidy: {test('test_GivenNothing_ThenNothing')} is not in the forge results", found)

    def test_a_fuzz_test_with_no_runs_is_refused(self):
        raw = copy.deepcopy(FIXTURE)
        raw[SUITE]["test_results"]["testFuzz_GivenAFuzzTest_ThenItRuns(uint256)"]["kind"]["Fuzz"]["runs"] = 0
        found = self.problems(Tested((test("testFuzz_GivenAFuzzTest_ThenItRuns"),)), raw)
        self.assertIn(f"FixtureSubsidy: {test('testFuzz_GivenAFuzzTest_ThenItRuns')} is a fuzz test with no runs", found)

    def test_a_fuzz_test_that_assumes_or_returns_early_is_refused(self):
        raw = copy.deepcopy(FIXTURE)
        tests = raw[SUITE]["test_results"]
        for name in ("Assumes", "Returns"):
            tests[f"testFuzz_GivenAFuzzTest_ThenIt{name}(uint256)"] = tests["testFuzz_GivenAFuzzTest_ThenItRuns(uint256)"]
            found = self.problems(Tested((test(f"testFuzz_GivenAFuzzTest_ThenIt{name}"),)), raw)
            self.assertTrue(any("calls vm.assume or returns early" in p for p in found), found)

    def test_a_malformed_result_is_refused(self):
        raw = copy.deepcopy(FIXTURE)
        del raw[SUITE]["test_results"]["test_GivenAUnitTest_ThenItPasses()"]["status"]
        found = self.problems(Tested((test("test_GivenAUnitTest_ThenItPasses"),)), raw)
        self.assertIn(f"forge: the result of {SUITE} test_GivenAUnitTest_ThenItPasses() is malformed", found)
        self.assertIn(f"forge: the suite {SUITE} has no test results", self.problems(Exempt("r"), {SUITE: {}}))
        self.assertIn("forge: the results are not a map of suites", self.problems(Exempt("r"), []))

    def test_a_test_named_twice_is_refused(self):
        twice = test("test_GivenAUnitTest_ThenItPasses")
        found = self.problems(Tested((twice, twice)))
        self.assertIn(f"FixtureSubsidy: {twice} is named twice (also by FixtureSubsidy)", found)

    def test_a_test_of_another_subsidy_is_refused(self):
        found = self.problems(Tested((test("test_GivenAUnitTest_ThenItPasses"),)), name="OtherSubsidy")
        self.assertIn(
            f"OtherSubsidy: {test('test_GivenAUnitTest_ThenItPasses')} is in a test contract that is not named after "
            "OtherSubsidy",
            found,
        )

    def test_a_test_outside_the_subsidy_tests_is_refused(self):
        raw = {"test/periphery/Other.t.sol:FixtureSubsidyTest": FIXTURE[SUITE]}
        outside = "test/periphery/Other.t.sol:FixtureSubsidyTest.test_GivenAUnitTest_ThenItPasses"
        found = self.problems(Tested((outside,)), raw)
        self.assertTrue(any("is outside the subsidy tests" in p for p in found), found)

    def test_a_gap_needs_a_linear_issue_in_its_test_name(self):
        passing = test("test_GivenAUnitTest_ThenItPasses")
        found = self.problems(Tested((), (Gap("", passing),)))
        self.assertIn(f"FixtureSubsidy: the gap {passing} has no Linear issue", found)
        found = self.problems(Tested((), (Gap("OX-1", passing),)))
        self.assertIn(f"FixtureSubsidy: the gap test {passing} does not carry its issue OX-1 in its name", found)

    def test_an_exemption_with_no_reason_is_refused(self):
        self.assertIn("FixtureSubsidy: its exemption has no reason", self.problems(Exempt("  ")))

    def test_an_exemption_whose_source_changed_is_refused(self):
        def found(source):
            entries = {"FixtureSubsidy": Exempt("a reason", source)}
            sources = {"FixtureSubsidy": "abc123abc123"}
            root = pathlib.Path(self.root.name)
            return registry.problems(FIXTURE, {"FixtureSubsidy": "test"}, entries, root, sources)

        self.assertEqual(found("abc123abc123"), [])
        self.assertIn(
            'FixtureSubsidy: its source changed since a reviewer accepted its exemption: review the reason, '
            'then set its source hash to "abc123abc123"',
            found("000000000000"),
        )

    def test_a_format_change_keeps_the_source_hash(self):
        self.assertEqual(registry.source_hash("a  b\n\tc"), registry.source_hash("a b c"))
        self.assertNotEqual(registry.source_hash("a b c"), registry.source_hash("a b d"))

    def test_a_stale_exemption_is_refused(self):
        found = registry.problems(FIXTURE, {}, {"GoneSubsidy": Exempt("r")}, pathlib.Path(self.root.name))
        self.assertIn("the registry names GoneSubsidy, which is not a subsidy under l1-contracts/src", found)

    def test_the_evidence_glob_matches_the_subsidy_tests(self):
        pattern = registry.glob_regex(registry.EVIDENCE)
        self.assertTrue(pattern.match("test/subsidy-check/subsidies/DepositSubsidy.quote.t.sol"))
        self.assertTrue(pattern.match("test/subsidy-check/fork/DepositSubsidy.gasRows.fork.t.sol"))
        self.assertFalse(pattern.match("test/periphery/OperationExecutor.t.sol"))

    def test_each_named_test_is_in_a_test_file(self):
        for name, entry in registry.SUBSIDIES.items():
            if isinstance(entry, Tested):
                for test_id in (*entry.tests, *(gap.test for gap in entry.gaps)):
                    path = registry.TEST_ID.match(test_id).group("path")
                    self.assertTrue((registry.L1 / path).exists(), f"{name}: {test_id}")


def family(**axes):
    return {"row": "dai", "intent": "deposit", "axes": axes, "exclude": []}


def row(**fields):
    return {"row": "dai", "intent": "deposit", **fields}


class States(unittest.TestCase):
    def test_the_repository_maps_each_state_to_one_gas_row(self):
        self.assertEqual(gas_rows.state_problems(), [])

    def test_every_mainnet_flow_has_a_corner_test_or_a_gap(self):
        found, _, _ = registry.flows.flows()
        entry = registry.SUBSIDIES["DepositSubsidy"]
        named = " ".join((*entry.tests, *(gap.test for gap in entry.gaps)))
        self.assertTrue(found)
        for f in found:
            self.assertIn(registry.gen.corner_test(f), named)
        gaps = {gap.issue for gap in registry.GAP_FLOW_TESTS}
        self.assertEqual(gaps, set(registry.flows.GAP_FLOWS.values()))

    def test_every_mainnet_flow_has_a_settlement_and_a_farming_test(self):
        found, _, _ = registry.flows.flows()
        entry = registry.SUBSIDIES["DepositSubsidy"]
        named = " ".join((*entry.tests, *(gap.test for gap in entry.gaps)))
        for f in found:
            self.assertIn(registry.gen.settlement_test(f), named)
            self.assertIn(registry.gen.farming_test(f), named)

    def test_each_gas_row_pin_is_evidence_of_the_deposit_subsidy(self):
        tests = set(registry.SUBSIDIES["DepositSubsidy"].tests)
        self.assertEqual(len(registry.gas_row_pins()), len(gas_rows.rows()))
        self.assertTrue(set(registry.gas_row_pins()) <= tests)

    def test_a_state_with_no_gas_row_is_refused(self):
        found = gas_rows.state_problems({"a": row(input="dai")}, {"families": {"f": family(input=["dai", "usdc"])}})
        self.assertIn("gas.json: f has no gas row for {'input': 'usdc'}. Add one, with its fork pin", found)

    def test_two_gas_rows_for_one_state_are_refused(self):
        found = gas_rows.state_problems(
            {"a": row(input="dai"), "b": row(input="dai")}, {"families": {"f": family(input=["dai"])}}
        )
        self.assertIn("gas.json: f has 2 gas rows for {'input': 'dai'}: ['a', 'b']", found)

    def test_a_gas_row_with_an_undeclared_value_is_refused(self):
        found = gas_rows.state_problems(
            {"a": row(input="dai"), "b": row(input="weth")}, {"families": {"f": family(input=["dai"])}}
        )
        self.assertIn("gas.json: b has input 'weth', which f does not declare", found)
        self.assertIn("gas.json: b is in no family of states.json, or matches no combination of its family", found)

    def test_a_gas_row_of_no_family_is_refused(self):
        found = gas_rows.state_problems({"a": {"row": "susds", "intent": "deposit"}}, {"families": {}})
        self.assertIn("gas.json: a is in no family of states.json, or matches no combination of its family", found)

    def test_an_exclusion_needs_a_reason(self):
        states = {"families": {"f": {**family(input=["dai", "usdc"]), "exclude": [{"when": {"input": "usdc"}}]}}}
        found = gas_rows.state_problems({"a": row(input="dai")}, states)
        self.assertIn("states.json: f excludes {'input': 'usdc'} with no reason", found)


if __name__ == "__main__":
    unittest.main()
