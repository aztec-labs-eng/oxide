"""Tests of formulas/registry.py: the shapes of subsidy that discovery must find, and the evidence it must refuse.

Run: python3 -I formulas/test_registry.py (check.sh runs it).
"""

import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import registry  # noqa: E402
from registry import Gap, Proved  # noqa: E402

PRICED = "contract DepositSubsidy { function price() internal view returns (uint256) { return tx.gasprice; } }"


def discover(**files: str) -> dict:
    with tempfile.TemporaryDirectory() as src:
        for name, code in files.items():
            (pathlib.Path(src) / f"{name}.sol").write_text(code)
        return registry.subsidy_contracts(pathlib.Path(src))


def halmos_log(*runs: tuple[str, str]) -> str:
    return "\n".join(f"Running 1 tests for test/X.t.sol:{contract}\n[PASS] {check}() (paths: 1)" for contract, check in runs)


SHARED = [("OperatorTableHalmosTest", check) for check in registry.SHARED_HALMOS]
PROVED = {"verdict": "PROVED", "expected": True}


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
        found = discover(a="contract Payer { function f() external view returns (uint256 p) { assembly { p := gasprice() } } }")
        self.assertEqual(found["Payer"], "it reads the gas price")

    def test_a_library_that_reads_the_base_fee_and_its_callers_are_subsidies(self):
        found = discover(
            a="library FeeMath { function price() internal view returns (uint256) { return block.basefee; } }",
            b="contract Pays { function f() external view returns (uint256) { return FeeMath.price(); } }",
        )
        self.assertIn("FeeMath", found)
        self.assertEqual(found["Pays"], "it calls the library FeeMath")

    def test_comments_and_strings_do_not_count(self):
        found = discover(a='contract Quiet {\n  // tx.gasprice\n  /* block.basefee */\n  string s = "gasprice()";\n}')
        self.assertNotIn("Quiet", found)

    def test_an_interface_is_not_a_subsidy(self):
        found = discover(a="interface IProverSubsidy { function pay() external; }")
        self.assertEqual(found, {})

    def test_the_repository_has_an_entry_for_each_subsidy(self):
        self.assertEqual(registry.subsidy_contracts().keys(), registry.SUBSIDIES.keys())


class Evidence(unittest.TestCase):
    def problems(self, entry, runs=(), results=None):
        return registry.problems(results or {}, halmos_log(*SHARED, *runs), {"X": "test"}, {"X": entry})

    def test_an_entry_with_no_evidence_is_refused(self):
        found = self.problems(Proved((), (), ()))
        self.assertIn("X: names no formula", found)
        self.assertIn("X: names no theorem", found)

    def test_a_link_in_another_contracts_test_is_refused(self):
        found = self.problems(
            Proved(("depositQuote",), ("check_link_depositQuote",), ("t",)),
            runs=[("DepositSubsidyLinkHalmosTest", "check_link_depositQuote")],
            results={"t": PROVED},
        )
        self.assertIn("X: formula depositQuote has no passing check_link_depositQuote in XLinkHalmosTest", found)

    def test_a_link_in_the_contracts_own_test_is_accepted(self):
        found = self.problems(
            Proved(("depositQuote",), ("check_link_depositQuote",), ("t",)),
            runs=[("XLinkHalmosTest", "check_link_depositQuote")],
            results={"t": PROVED},
        )
        self.assertEqual(found, [])

    def test_an_expected_counterexample_is_not_a_theorem(self):
        found = self.problems(
            Proved(("depositQuote",), ("check_link_depositQuote",), ("t",)),
            runs=[("XLinkHalmosTest", "check_link_depositQuote")],
            results={"t": {"verdict": "COUNTER", "expected": True}},
        )
        self.assertIn("X: prove.py gave COUNTER for t: a theorem must be proved", found)

    def test_a_gap_needs_a_linear_issue(self):
        found = self.problems(
            Proved(("depositQuote",), ("check_link_depositQuote",), ("t",), (Gap("", "g"),)),
            runs=[("XLinkHalmosTest", "check_link_depositQuote")],
            results={"t": PROVED, "g": {"verdict": "COUNTER", "expected": True}},
        )
        self.assertIn("X: the gap g has no Linear issue", found)


if __name__ == "__main__":
    unittest.main()
