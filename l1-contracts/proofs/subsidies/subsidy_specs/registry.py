"""The subsidy contracts that the proof check knows, and the evidence that each one needs.

A subsidy is a contract or library under l1-contracts/src that:

- has a name that ends in `Subsidy`, or inherits an interface named `I...Subsidy`;
- reads the gas price: `tx.gasprice` or `block.basefee`, or `gasprice()` or `basefee()` in assembly;
- inherits a subsidy, under any name or import alias, through any number of parents; or
- calls a library that is a subsidy.

Each one is either proved, with its solift specs, the theorems and the Halmos checks it needs, or exempt, with the
reason. A proved subsidy also lists its known gaps, each with its Linear issue. check.sh runs this after solift and
Halmos, and it fails when:

- a subsidy is not in the registry, or the registry names a contract that does not exist;
- the solift record has a failure, or one of its shared operator checks did not pass;
- a proved subsidy names no spec or no theorem, or a spec that the record does not have;
- a spec's target is not a function of the subsidy (or of its harness), its link did not pass, or its vectors did not
  run or did not all agree;
- a theorem is not proved with a witness, or rests on mulDiv outside the domain where its lemma is proved;
- a mainnet flow has no theorem, or its theorem did not give its result: proved, or for a known gap the counterexample
  with its issue;
- a Halmos check of a subsidy has no PASS line in a test contract named after that subsidy;
- a gap has no Linear issue, or its check did not give the result it pins.

The discovery reads source, so it cannot see a free function that reads the gas price, a price that a caller passes in
as a parameter, or pricing that another contract does through an external call. A reviewer asks for those.

Run: python3 -I subsidy_specs/registry.py <solift record> <Halmos log>
"""

import json
import pathlib
import re
import sys
from dataclasses import dataclass

if __name__ == "__main__":
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from subsidy_specs import flows  # noqa: E402

SRC = pathlib.Path(__file__).resolve().parents[3] / "src"
ANSI = re.compile(r"\x1b\[[0-9;]*m")
RUNNING = re.compile(r"^Running \d+ tests? for [^:]+:(\w+)$")
PASS = re.compile(r"^\[PASS\] (check_\w+)\(")


@dataclass(frozen=True)
class Gap:
    issue: str
    """The Linear issue of the gap, such as OX-2234."""
    check: str
    """A check_gap_ Halmos check that holds today, or the id of a solift theorem that is an expected counterexample."""


@dataclass(frozen=True)
class Proved:
    specs: tuple[str, ...]
    """The solift specs of the subsidy's functions, by name."""
    theorems: tuple[str, ...]
    """The theorems that must be proved, by id, in those specs."""
    halmos: tuple[str, ...] = ()
    gaps: tuple[Gap, ...] = ()


@dataclass(frozen=True)
class Exempt:
    reason: str


def _flow_theorems() -> tuple[tuple[str, ...], tuple[Gap, ...]]:
    """A theorem for each mainnet flow that must be live, and a gap for each one that is a known gap."""
    found, _, _ = flows.flows()
    live = tuple(f"flow {f.id}" for f in found if f.id not in flows.GAP_FLOWS)
    return live, tuple(Gap(issue, f"flow {flow}") for flow, issue in flows.GAP_FLOWS.items())


LIVE_FLOWS, GAP_FLOWS = _flow_theorems()

SUBSIDIES = {
    "DepositSubsidy": Proved(
        specs=("deposit-quote", "deposit-priced-gas", "deposit-sweep-gas-ceiling"),
        theorems=(
            "deposit-no-farming",
            "deposit-liveness",
            "liveness-dominates-lower-prices",
            "priced-gas-at-most-gas-used",
            "sweep-gas-ceiling-zero-prices-no-gas",
            *LIVE_FLOWS,
        ),
        halmos=("check_read_openMeterMarksOnlyARelayerTransaction",),
        gaps=(
            Gap("OX-2234", "check_gap_depositPricesEveryTokenAtOneDollar"),
            Gap("OX-2234", "susds-resweep-no-farming"),
            *GAP_FLOWS,
        ),
    ),
    "PlainWithdrawalSubsidy": Proved(
        specs=("withdrawal-quote",),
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


def _contract_of(target: str) -> str:
    """The contract of a target `path:Contract.function`."""
    return target.rpartition(":")[2].partition(".")[0]


def _record_problems(record: dict) -> list[str]:
    found = [f"solift: {failure}" for failure in record.get("failures", [])]
    if not record.get("ok") and not found:
        found.append("solift: the record is not ok")
    link = record.get("link") or {}
    found += [f"solift: {problem}" for problem in link.get("problems") or []]
    shared = link.get("shared") or []
    if not shared:
        found.append("solift: the record has no operator checks")
    for check in shared:
        if check.get("verdict") != "PASS":
            found.append(f"solift: the operator check {check.get('check')} gave {check.get('verdict')}")
    return found


def _spec_problems(name: str, spec: dict) -> list[str]:
    found = []
    contract = _contract_of(spec["target"])
    if contract not in (name, f"{name}Harness"):
        found.append(f"{name}: spec {spec['spec']} targets {spec['target']}, which is not a function of {name}")
    links = spec.get("link") or []
    if not any(c.get("check") == "check_link" for c in links):
        found.append(f"{name}: spec {spec['spec']} has no link check")
    for check in links:
        if check.get("verdict") != "PASS":
            found.append(f"{name}: spec {spec['spec']}: {check.get('check')} gave {check.get('verdict')}")
    vectors = spec.get("vectors") or {}
    count, agree = vectors.get("count", 0), vectors.get("agree")
    if not count or agree != count:
        found.append(f"{name}: spec {spec['spec']}: the vectors did not run or did not all agree ({agree} of {count})")
    if not spec.get("ok") or spec.get("failures"):
        found.append(f"{name}: spec {spec['spec']} has failures: {'; '.join(spec.get('failures') or [])}")
    return found


def _theorem_problems(name: str, tid: str, result: dict | None) -> list[str]:
    if result is None:
        return [f"{name}: no spec of {name} has the theorem {tid}"]
    if result["verdict"] != "PROVED" or result["witness"] != "WITNESS" or not result["ok"]:
        return [f"{name}: solift gave {result['verdict']} for {tid}: a theorem must be proved with a witness"]
    if result["lemma_domain"] not in ("established", "not-used"):
        return [f"{name}: {tid} rests on mulDiv where its lemma is not proved ({result['lemma_domain']})"]
    return []


def _gap_problems(name: str, gap: Gap, result: dict | None, owned: set[str]) -> list[str]:
    found = []
    if not re.fullmatch(r"[A-Z]+-\d+", gap.issue):
        found.append(f"{name}: the gap {gap.check} has no Linear issue")
    if gap.check.startswith("check_"):
        if gap.check not in owned:
            found.append(f"{name}: Halmos has no PASS for the gap {gap.check} in a test named after {name}")
    elif result is None:
        found.append(f"{name}: no spec of {name} has the gap {gap.check}")
    elif result["verdict"] != "COUNTEREXAMPLE" or result["expected"] != "counterexample" or not result["ok"]:
        found.append(f"{name}: solift gave {result['verdict']} for the gap {gap.check}, not the counterexample it pins")
    elif result.get("issue") != gap.issue:
        found.append(f"{name}: the gap {gap.check} names {result.get('issue')} in its spec, not {gap.issue}")
    return found


def problems(record: dict, halmos_log: str, contracts: dict | None = None, entries: dict = SUBSIDIES) -> list[str]:
    found = []
    contracts = subsidy_contracts() if contracts is None else contracts
    for name in sorted(contracts.keys() - entries.keys()):
        found.append(f"{name} is a subsidy ({contracts[name]}) with no entry in the registry: prove or exempt it")
    for name in sorted(entries.keys() - contracts.keys()):
        found.append(f"the registry names {name}, which is not a subsidy under l1-contracts/src")
    found += _record_problems(record)
    specs = {spec["spec"]: spec for spec in record.get("specs") or []}
    passes = halmos_passes(halmos_log)
    for name, entry in entries.items():
        if isinstance(entry, Exempt):
            continue
        if not entry.specs:
            found.append(f"{name}: names no spec")
        if not entry.theorems:
            found.append(f"{name}: names no theorem")
        theorems = {}
        for spec_name in entry.specs:
            if spec_name not in specs:
                found.append(f"{name}: names the spec {spec_name}, which the solift record does not have")
                continue
            found += _spec_problems(name, specs[spec_name])
            for result in specs[spec_name].get("theorems") or []:
                if result["id"] in theorems:
                    found.append(f"{name}: two specs of {name} have the theorem {result['id']}")
                theorems[result["id"]] = result
        owned = {c for contract, c in passes if contract and contract.startswith(name)}
        for check in entry.halmos:
            if check not in owned:
                found.append(f"{name}: Halmos has no PASS for {check} in a test contract named after {name}")
        for tid in entry.theorems:
            found += _theorem_problems(name, tid, theorems.get(tid))
        for gap in entry.gaps:
            found += _gap_problems(name, gap, theorems.get(gap.check), owned)
    return found


def main() -> None:
    record = json.loads(pathlib.Path(sys.argv[1]).read_text())
    halmos_log = pathlib.Path(sys.argv[2]).read_text()
    found = problems(record, halmos_log)
    for problem in found:
        print(f"registry: {problem}", file=sys.stderr)
    proved = [name for name, entry in SUBSIDIES.items() if isinstance(entry, Proved)]
    print(f"registry: {len(proved)} proved ({', '.join(proved)}), {len(SUBSIDIES) - len(proved)} exempt")
    sys.exit(1 if found else 0)


if __name__ == "__main__":
    main()
