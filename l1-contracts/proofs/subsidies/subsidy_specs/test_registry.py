"""Tests of registry.py: the shapes of subsidy that discovery must find, and the evidence it must refuse.

Run: python3 -I subsidy_specs/test_registry.py (check.sh runs it).
"""

import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from subsidy_specs import registry  # noqa: E402
from subsidy_specs.registry import Gap, Proved  # noqa: E402

PRICED = "contract DepositSubsidy { function price() internal view returns (uint256) { return tx.gasprice; } }"


def discover(**files: str) -> dict:
    with tempfile.TemporaryDirectory() as src:
        for name, code in files.items():
            (pathlib.Path(src) / f"{name}.sol").write_text(code)
        return registry.subsidy_contracts(pathlib.Path(src))


def halmos_log(*runs: tuple[str, str]) -> str:
    return "\n".join(
        f"Running 1 tests for test/X.t.sol:{contract}\n[PASS] {check}() (paths: 1)" for contract, check in runs
    )


TARGET = "src/X.sol:X.f"


def theorem(tid, verdict="PROVED", witness="WITNESS", ok=True, lemma="established", expected="proved", issue=None):
    return {"id": tid, "verdict": verdict, "witness": witness, "ok": ok, "lemma_domain": lemma, "expected": expected,
            "issue": issue}  # fmt: skip


def spec(name="x", target=TARGET, theorems=(), link="PASS", vectors=(10, 10), failures=()):
    return {
        "spec": name,
        "target": target,
        "theorems": list(theorems),
        "link": [{"contract": "XFLink", "check": "check_link", "verdict": link}],
        "vectors": {"count": vectors[0], "agree": vectors[1]},
        "ok": not failures,
        "failures": list(failures),
    }


def record(*specs, failures=(), operator="PASS"):
    shared = [{"contract": "SoliftOperators", "check": "check_row_addRevertsExactlyOnOverflow", "verdict": operator}]
    return {
        "ok": not failures,
        "failures": list(failures),
        "link": {"problems": [], "shared": shared},
        "specs": list(specs),
    }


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

    def test_comments_and_strings_do_not_count(self):
        found = discover(a='contract Quiet {\n  // tx.gasprice\n  /* block.basefee */\n  string s = "gasprice()";\n}')
        self.assertNotIn("Quiet", found)

    def test_an_interface_is_not_a_subsidy(self):
        found = discover(a="interface IProverSubsidy { function pay() external; }")
        self.assertEqual(found, {})

    def test_the_repository_has_an_entry_for_each_subsidy(self):
        self.assertEqual(registry.subsidy_contracts().keys(), registry.SUBSIDIES.keys())


class Evidence(unittest.TestCase):
    def problems(self, entry, rec, runs=()):
        return registry.problems(rec, halmos_log(*runs), {"X": "test"}, {"X": entry})

    def test_an_entry_with_its_evidence_is_accepted(self):
        entry = Proved(("x",), ("t",), ("check_read_r",), (Gap("OX-1", "g"), Gap("OX-2", "check_gap_h")))
        rec = record(spec(theorems=[theorem("t"), theorem("g", "COUNTEREXAMPLE", None, expected="counterexample",
                                                        issue="OX-1")]))  # fmt: skip
        found = self.problems(entry, rec, runs=[("XReadsHalmosTest", "check_read_r"), ("XGapsTest", "check_gap_h")])
        self.assertEqual(found, [])

    def test_an_entry_with_no_evidence_is_refused(self):
        found = self.problems(Proved((), ()), record())
        self.assertIn("X: names no spec", found)
        self.assertIn("X: names no theorem", found)

    def test_a_spec_that_the_record_does_not_have_is_refused(self):
        found = self.problems(Proved(("y",), ("t",)), record(spec(theorems=[theorem("t")])))
        self.assertIn("X: names the spec y, which the solift record does not have", found)
        self.assertIn("X: no spec of X has the theorem t", found)

    def test_a_spec_of_another_contract_is_refused(self):
        found = self.problems(Proved(("x",), ("t",)), record(spec(target="src/Y.sol:Y.f", theorems=[theorem("t")])))
        self.assertIn("X: spec x targets src/Y.sol:Y.f, which is not a function of X", found)

    def test_a_spec_of_the_contracts_harness_is_accepted(self):
        found = self.problems(Proved(("x",), ("t",)), record(spec(target="h.sol:XHarness.f", theorems=[theorem("t")])))
        self.assertEqual(found, [])

    def test_a_spec_whose_link_did_not_pass_is_refused(self):
        found = self.problems(Proved(("x",), ("t",)), record(spec(link="COUNTEREXAMPLE", theorems=[theorem("t")])))
        self.assertIn("X: spec x: check_link gave COUNTEREXAMPLE", found)

    def test_a_spec_whose_vectors_did_not_run_or_disagree_is_refused(self):
        for vectors in ((0, None), (10, 9)):
            found = self.problems(Proved(("x",), ("t",)), record(spec(vectors=vectors, theorems=[theorem("t")])))
            self.assertTrue(any("the vectors did not run or did not all agree" in p for p in found), found)

    def test_a_record_with_no_link_vectors_or_theorems_is_refused_as_missing_evidence(self):
        bare = {**spec(), "link": None, "vectors": None, "theorems": None}
        found = self.problems(Proved(("x",), ("t",)), {**record(bare), "link": None})
        self.assertIn("solift: the record has no operator checks", found)
        self.assertIn("X: spec x has no link check", found)
        self.assertIn("X: spec x: the vectors did not run or did not all agree (None of 0)", found)
        self.assertIn("X: no spec of X has the theorem t", found)

    def test_a_record_with_a_failure_or_a_failed_operator_check_is_refused(self):
        found = self.problems(Proved(("x",), ("t",)), record(spec(theorems=[theorem("t")]), failures=("boom",)))
        self.assertIn("solift: boom", found)
        found = self.problems(Proved(("x",), ("t",)), record(spec(theorems=[theorem("t")]), operator="TIMEOUT"))
        self.assertIn("solift: the operator check check_row_addRevertsExactlyOnOverflow gave TIMEOUT", found)

    def test_an_expected_counterexample_is_not_a_theorem(self):
        result = theorem("t", "COUNTEREXAMPLE", None, expected="counterexample", issue="OX-1")
        found = self.problems(Proved(("x",), ("t",)), record(spec(theorems=[result])))
        self.assertIn("X: solift gave COUNTEREXAMPLE for t: a theorem must be proved with a witness", found)

    def test_a_theorem_outside_the_lemma_domain_is_refused(self):
        for lemma in ("not-established", "unknown"):
            found = self.problems(Proved(("x",), ("t",)), record(spec(theorems=[theorem("t", lemma=lemma)])))
            self.assertIn(f"X: t rests on mulDiv where its lemma is not proved ({lemma})", found)

    def test_a_gap_needs_a_linear_issue_and_its_pinned_result(self):
        proved_gap = theorem("g", issue="")
        found = self.problems(
            Proved(("x",), ("t",), (), (Gap("", "g"),)), record(spec(theorems=[theorem("t"), proved_gap]))
        )
        self.assertIn("X: the gap g has no Linear issue", found)
        self.assertIn("X: solift gave PROVED for the gap g, not the counterexample it pins", found)

    def test_a_gap_with_another_issue_in_its_spec_is_refused(self):
        gap = theorem("g", "COUNTEREXAMPLE", None, expected="counterexample", issue="OX-9")
        found = self.problems(
            Proved(("x",), ("t",), (), (Gap("OX-1", "g"),)), record(spec(theorems=[theorem("t"), gap]))
        )
        self.assertIn("X: the gap g names OX-9 in its spec, not OX-1", found)

    def test_a_halmos_check_in_another_subsidys_test_is_refused(self):
        entry = Proved(("x",), ("t",), ("check_read_r",), (Gap("OX-1", "check_gap_h"),))
        rec = record(spec(theorems=[theorem("t")]))
        found = self.problems(entry, rec, runs=[("YReadsHalmosTest", "check_read_r"), ("YGapsTest", "check_gap_h")])
        self.assertIn("X: Halmos has no PASS for check_read_r in a test contract named after X", found)
        self.assertIn("X: Halmos has no PASS for the gap check_gap_h in a test named after X", found)

    def test_every_mainnet_flow_has_a_theorem_or_a_gap(self):
        flows, _, _ = registry.flows.flows()
        entry = registry.SUBSIDIES["DepositSubsidy"]
        needed = set(entry.theorems) | {gap.check for gap in entry.gaps}
        self.assertTrue(flows)
        self.assertEqual({f"flow {f.id}" for f in flows} - needed, set())


if __name__ == "__main__":
    unittest.main()
