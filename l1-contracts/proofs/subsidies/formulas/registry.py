"""The subsidy contracts that the proof check knows, and the evidence that each one needs.

A subsidy is a contract or library under l1-contracts/src that:

- has a name that ends in `Subsidy`, or inherits an interface named `I...Subsidy`;
- reads the gas price: `tx.gasprice` or `block.basefee`, or `gasprice()` or `basefee()` in assembly;
- inherits a subsidy, under any name or import alias, through any number of parents; or
- calls a library that is a subsidy.

Each one is either proved, with its formulas, the Halmos checks and the prove.py results it needs, or exempt, with the
reason. A proved subsidy also lists its known gaps, each with its Linear issue. check.sh runs this after prove.py and
Halmos, and it fails when:

- a subsidy is not in the registry, or the registry names a contract that does not exist;
- a proved subsidy names no formula or no theorem, or a formula that subsidies.py does not define;
- a formula has no check_link_ test that passes in the subsidy's own `<Subsidy>LinkHalmosTest`;
- a Halmos check of a subsidy has no PASS line in a test contract named after that subsidy;
- a theorem is missing or is not proved. An expected counterexample is valid only as a gap;
- a gap has no Linear issue, or its check did not give the result it pins.

The discovery reads source, so it cannot see a free function that reads the gas price, a price that a caller passes in
as a parameter, or pricing that another contract does through an external call. A reviewer asks for those.

Run: python3 -I formulas/registry.py <prove.py results> <Halmos log>
"""

import json
import pathlib
import re
import sys
from dataclasses import dataclass

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from flows import GAP_FLOWS  # noqa: E402
from subsidies import FORMULAS  # noqa: E402

SRC = pathlib.Path(__file__).resolve().parents[3] / "src"


@dataclass(frozen=True)
class Gap:
    issue: str
    """The Linear issue of the gap, such as OX-2234."""
    check: str
    """A check_gap_ Halmos check that holds today, or a prove.py result that is an expected counterexample."""


@dataclass(frozen=True)
class Proved:
    formulas: tuple[str, ...]
    halmos: tuple[str, ...]
    theorems: tuple[str, ...]
    gaps: tuple[Gap, ...] = ()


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
        ),
        theorems=(
            "deposit-no-farming",
            "deposit-liveness",
            "priced-gas-at-most-gas-used",
            "liveness-dominates-lower-prices",
            "mainnet-flows-live-at-their-targets",
        ),
        gaps=(
            Gap("OX-2234", "check_gap_depositPricesEveryTokenAtOneDollar"),
            Gap("OX-2234", "susds-resweep-no-farming"),
            *(Gap(issue, f"flow {flow}") for flow, issue in GAP_FLOWS.items()),
        ),
    ),
    "PlainWithdrawalSubsidy": Proved(
        formulas=("withdrawalQuote",),
        halmos=("check_link_withdrawalQuote",),
        theorems=("withdrawal-no-farming-against-the-model",),
        gaps=(Gap("OX-1709", "check_gap_withdrawalPaysEverySubsidyInOneTransaction"),),
    ),
    "MigrationSubsidy": Exempt(
        "It pays the gas plus a profit with no fee to offset it, and only once the source portal is frozen. Its "
        "no-farming argument rests on the freeze, so it needs its own model."
    ),
    "ProverSubsidy": Exempt("It pays a flat amount per claim that the owner sets. It prices no gas."),
    "OperationExecutor": Exempt(
        "It reads tx.gasprice to require that the payout covers the relayer's gas. It pays nothing from a pot."
    ),
}

COMMENT_OR_STRING = re.compile(r"//[^\n]*|/\*.*?\*/|\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'", re.S)
DECLARATION = re.compile(r"\b(contract|library|interface)\s+(\w+)\s*(?:is\s+([^{]*))?\{")
IMPORT_LIST = re.compile(r"\bimport\s*\{([^}]*)\}")
ALIAS = re.compile(r"\b(\w+)\s+as\s+(\w+)")
GAS_PRICE_READ = re.compile(r"\btx\s*\.\s*gasprice\b|\bblock\s*\.\s*basefee\b|\b(?:gasprice|basefee)\s*\(\s*\)")
INTERFACE_SUBSIDY = re.compile(r"I\w*Subsidy")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
RUNNING = re.compile(r"^Running \d+ tests? for [^:]+:(\w+)$")
PASS = re.compile(r"^\[PASS\] (check_\w+)\(")


@dataclass(frozen=True)
class Unit:
    kind: str
    name: str
    bases: tuple[str, ...]
    body: str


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
        for m in DECLARATION.finditer(code):
            kind, name, bases = m.group(1), m.group(2), m.group(3) or ""
            found.append(Unit(kind, name, _bases(bases, aliases), _body(code, m.end() - 1)))
    return found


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
            library = next((lib for lib in found if lib in libraries and re.search(rf"\b{lib}\s*\.", u.body)), None)
            if parent or library:
                found[u.name] = f"it inherits {parent}" if parent else f"it calls the library {library}"
                changed = True
    return found


def halmos_passes(halmos_log: str) -> set[tuple[str, str]]:
    """Each (test contract, check) with a PASS line in the Halmos log."""
    passes, contract = set(), None
    for line in ANSI.sub("", halmos_log).splitlines():
        running = RUNNING.match(line.strip())
        if running:
            contract = running.group(1)
            continue
        passed = PASS.match(line.strip())
        if passed:
            passes.add((contract, passed.group(1)))
    return passes


def problems(results: dict, halmos_log: str, contracts: dict | None = None, entries: dict = SUBSIDIES) -> list[str]:
    found = []
    contracts = subsidy_contracts() if contracts is None else contracts
    for name in sorted(contracts.keys() - entries.keys()):
        found.append(f"{name} is a subsidy ({contracts[name]}) with no entry in formulas/registry.py: prove or exempt it")
    for name in sorted(entries.keys() - contracts.keys()):
        found.append(f"formulas/registry.py names {name}, which is not a subsidy under l1-contracts/src")
    passes = halmos_passes(halmos_log)
    for check in SHARED_HALMOS:
        if not any(c == check for _, c in passes):
            found.append(f"Halmos has no PASS for {check}")
    defined = {make().name for make in FORMULAS}
    for name, entry in entries.items():
        if isinstance(entry, Exempt):
            continue
        owned = {c for contract, c in passes if contract and contract.startswith(name)}
        if not entry.formulas:
            found.append(f"{name}: names no formula")
        if not entry.theorems:
            found.append(f"{name}: names no theorem")
        for formula in entry.formulas:
            if formula not in defined:
                found.append(f"{name}: formula {formula} is not in subsidies.FORMULAS")
            if (f"{name}LinkHalmosTest", f"check_link_{formula}") not in passes:
                found.append(f"{name}: formula {formula} has no passing check_link_{formula} in {name}LinkHalmosTest")
        for check in entry.halmos:
            if check not in owned:
                found.append(f"{name}: Halmos has no PASS for {check} in a test contract named after {name}")
        for tid in entry.theorems:
            if tid not in results:
                found.append(f"{name}: prove.py gave no result for {tid}")
            elif results[tid]["verdict"] != "PROVED" or not results[tid]["expected"]:
                found.append(f"{name}: prove.py gave {results[tid]['verdict']} for {tid}: a theorem must be proved")
        for gap in entry.gaps:
            if not re.fullmatch(r"[A-Z]+-\d+", gap.issue):
                found.append(f"{name}: the gap {gap.check} has no Linear issue")
            if gap.check.startswith("check_"):
                if gap.check not in owned:
                    found.append(f"{name}: Halmos has no PASS for the gap {gap.check} in a test named after {name}")
            elif gap.check not in results:
                found.append(f"{name}: prove.py gave no result for the gap {gap.check}")
            elif results[gap.check]["verdict"] != "COUNTER" or not results[gap.check]["expected"]:
                found.append(f"{name}: prove.py gave {results[gap.check]['verdict']} for the gap {gap.check}")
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
