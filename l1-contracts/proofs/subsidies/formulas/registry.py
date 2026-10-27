"""The subsidy contracts that the proof check knows, and the evidence that each one needs.

A subsidy is a contract under l1-contracts/src whose name ends in `Subsidy`, or that inherits an interface named
`I...Subsidy`. Each one is either proved, with its formulas, the Halmos checks and the prove.py results it needs, or
exempt, with the reason. check.sh runs this after prove.py and Halmos, and it fails when:

- a subsidy is not in the registry, or the registry names a contract that does not exist;
- a proved subsidy names a formula that subsidies.py does not define, or a formula without its check_link_ test;
- a Halmos check that the registry needs has no PASS line in the Halmos log;
- a prove.py result that the registry needs is missing or is not the expected result.

Run: python3 -I formulas/registry.py <prove.py results> <Halmos log>
"""

import json
import pathlib
import re
import sys
from dataclasses import dataclass

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from subsidies import FORMULAS  # noqa: E402

SRC = pathlib.Path(__file__).resolve().parents[3] / "src"


@dataclass(frozen=True)
class Proved:
    formulas: tuple[str, ...]
    halmos: tuple[str, ...]
    theorems: tuple[str, ...]


@dataclass(frozen=True)
class Exempt:
    reason: str


# The facts about the operators that every link rests on.
SHARED_HALMOS = (
    "check_lemma_minIsTheSmallerValue",
    "check_lemma_mulModOfHalfWidthOperandsIsTheProduct",
    "check_lemma_mulDivOfHalfWidthOperandsIsTheFloor",
    "check_row_addRevertsExactlyOnOverflow",
    "check_row_subRevertsExactlyBelowZero",
    "check_row_mulRevertsExactlyOnOverflow",
    "check_row_divRevertsExactlyOnZero",
    "check_row_mulDivOfHalfWidthOperandsRevertsExactlyOnZero",
)

SUBSIDIES = {
    "DepositSubsidy": Proved(
        formulas=("depositQuote", "depositPricedGas"),
        halmos=(
            "check_link_depositQuote",
            "check_link_depositPricedGas",
            "check_read_openMeterMarksOnlyARelayerTransaction",
            "check_gap_depositPricesEveryTokenAtOneDollar",
        ),
        theorems=(
            "deposit-no-farming",
            "deposit-liveness",
            "priced-gas-at-most-gas-used",
            "dai-first-sweep-live-at-the-target",
            "dai-resweep-live-at-the-target",
            "susds-resweep-no-farming",
        ),
    ),
    "PlainWithdrawalSubsidy": Proved(
        formulas=("withdrawalQuote",),
        halmos=("check_link_withdrawalQuote", "check_gap_withdrawalPaysEverySubsidyInOneTransaction"),
        theorems=("withdrawal-no-farming-against-the-model",),
    ),
    "MigrationSubsidy": Exempt(
        "It pays the gas plus a profit with no fee to offset it, and only once the source portal is frozen. Its "
        "no-farming argument rests on the freeze, so it needs its own model."
    ),
    "ProverSubsidy": Exempt("It pays a flat amount per claim that the owner sets. It prices no gas."),
}

CONTRACT = re.compile(r"^\s*(?:abstract\s+)?contract\s+(\w+)(?:\s+is\s+([^{]+))?\s*\{", re.M)


def subsidy_contracts() -> set[str]:
    found = set()
    for path in SRC.rglob("*.sol"):
        for m in CONTRACT.finditer(path.read_text()):
            name, bases = m.group(1), m.group(2) or ""
            if name.endswith("Subsidy") or re.search(r"\bI\w*Subsidy\b", bases):
                found.add(name)
    return found


def problems(results: dict, halmos_log: str) -> list[str]:
    found = []
    contracts = subsidy_contracts()
    for name in sorted(contracts - SUBSIDIES.keys()):
        found.append(f"{name} is a subsidy with no entry in formulas/registry.py: prove it or exempt it")
    for name in sorted(SUBSIDIES.keys() - contracts):
        found.append(f"formulas/registry.py names {name}, which is not a contract under l1-contracts/src")
    passed = set(re.findall(r"^\[PASS\] (check_\w+)\(", re.sub(r"\x1b\[[0-9;]*m", "", halmos_log), re.M))
    defined = {make().name for make in FORMULAS}
    required_halmos = list(SHARED_HALMOS)
    for name, entry in SUBSIDIES.items():
        if isinstance(entry, Exempt):
            continue
        for formula in entry.formulas:
            if formula not in defined:
                found.append(f"{name}: formula {formula} is not in subsidies.FORMULAS")
            if f"check_link_{formula}" not in entry.halmos:
                found.append(f"{name}: formula {formula} has no check_link_{formula} in its Halmos checks")
        required_halmos += entry.halmos
        for tid in entry.theorems:
            if tid not in results:
                found.append(f"{name}: prove.py gave no result for {tid}")
            elif not results[tid]["expected"]:
                found.append(f"{name}: prove.py gave {results[tid]['verdict']} for {tid}, not the expected result")
    for check in required_halmos:
        if check not in passed:
            found.append(f"Halmos has no PASS for {check}")
    return found


def main() -> None:
    results = json.loads(pathlib.Path(sys.argv[1]).read_text())
    halmos_log = pathlib.Path(sys.argv[2]).read_text()
    found = problems(results, halmos_log)
    for problem in found:
        print(f"registry: {problem}", file=sys.stderr)
    proved = [name for name, entry in SUBSIDIES.items() if isinstance(entry, Proved)]
    print(f"registry: {len(proved)} proved ({', '.join(proved)}), {len(SUBSIDIES) - len(proved)} exempt")
    sys.exit(1 if found else 0)


if __name__ == "__main__":
    main()
