"""Writes the forge tests that the subsidy check generates from gas.json.

- test/subsidy-check/fork/DepositSubsidy.gasRows.fork.t.sol: the fork pin of each gas row, named by its `test` field, and the
  staging of each row, in the order that the measurements need: the deposit rows, then the registration rows.

Run: python3 -I gen.py           writes the files.
     python3 -I gen.py --check   fails when a file is stale, or when a gas row has no pin.
"""

import difflib
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import gas_rows  # noqa: E402

L1 = HERE.parent
PINS = L1 / "test" / "subsidy-check" / "fork" / "DepositSubsidy.gasRows.fork.t.sol"
PIN_SUITE = "DepositSubsidyGasRowsForkTest"
STAGED_INTENTS = ("deposit", "registration")
PIN_TEST = re.compile(r"^test/subsidy-check/fork/DepositSubsidy\.gasRows\.fork\.t\.sol:(test_\w+)$")
HEADER = "// SPDX-License-Identifier: Apache-2.0\npragma solidity >=0.8.27;\n"


def staged_rows(rows: dict[str, dict]) -> list[str]:
    """The gas rows in staging order: the deposit rows, then the registration rows, each in gas.json order."""
    return [name for intent in STAGED_INTENTS for name, g in rows.items() if g["intent"] == intent]


def pins_source(rows: dict[str, dict]) -> str:
    out = [
        HEADER,
        'import {DepositSubsidyGasRowsFixture} from "@test/subsidy-check/fork/DepositSubsidyGasRowsFixture.sol";',
        "",
        f"contract {PIN_SUITE} is DepositSubsidyGasRowsFixture {{",
        "  function _stageRows() internal override {",
        *(f'    _stageRow("{name}");' for name in staged_rows(rows)),
        "  }",
        "",
    ]
    for name, g in rows.items():
        m = PIN_TEST.match(g["test"])
        if m is not None:
            out += [f"  function {m.group(1)}() external {{", f'    _checkRow("{name}");', "  }", ""]
    out[-1] = "}"
    return "\n".join(out) + "\n"


def problems(rows: dict[str, dict]) -> list[str]:
    out = []
    tests = {}
    for name, g in rows.items():
        if g["intent"] not in STAGED_INTENTS:
            out.append(f"gas.json: {name} has the intent {g['intent']}, which the fork fixture cannot stage")
        m = PIN_TEST.match(g.get("test", ""))
        if m is None:
            out.append(f"gas.json: {name} names its pin {g.get('test')!r}, not {PINS.relative_to(L1)}:test_...")
        elif m.group(1) in tests:
            out.append(f"gas.json: {name} and {tests[m.group(1)]} name the same pin {m.group(1)}")
        else:
            tests[m.group(1)] = name
    return out + gas_rows.state_problems(rows)


def outputs() -> tuple[dict[pathlib.Path, str], list[str]]:
    rows = gas_rows.rows()
    return {PINS: pins_source(rows)}, problems(rows)


def main() -> int:
    check = "--check" in sys.argv[1:]
    files, found = outputs()
    for problem in found:
        print(f"gen.py: {problem}", file=sys.stderr)
    stale = 0
    for path, text in files.items():
        current = path.read_text() if path.exists() else ""
        if current == text:
            continue
        if check:
            stale += 1
            print(f"gen.py: {path.relative_to(L1)} is stale. Run python3 -I subsidy-check/gen.py", file=sys.stderr)
            sys.stderr.writelines(
                difflib.unified_diff(current.splitlines(True), text.splitlines(True), "committed", "generated", n=1)
            )
        else:
            path.write_text(text)
            print(f"gen.py: wrote {path.relative_to(L1)}")
    return 1 if found or stale else 0


if __name__ == "__main__":
    sys.exit(main())
