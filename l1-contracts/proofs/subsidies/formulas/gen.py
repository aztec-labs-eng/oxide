"""Emits the generated files of the subsidy proof check from subsidies.py.

- test/generated/SubsidyFormulas.sol (committed): each formula as Solidity, which the Halmos link proofs compare with
  the contracts. With --check, gen.py writes nothing and fails if this file is not what subsidies.py gives.
- With --vectors, test/generated/vectors.txt (not committed): inputs for each formula, with the result that its z3
  model gives. The forge test test/SubsidyFormulaVectors.t.sol runs the Solidity on the same inputs, so the two back
  ends of dsl.py are checked against each other. The inputs are those that z3 finds at the boundary of each
  comparison of the formula (a sample: z3 may find none for a comparison), then random inputs that pay, pay nothing and
  revert.

Run from l1-contracts/proofs/subsidies: python3 -I formulas/gen.py [--check | --vectors].
"""

import pathlib
import random
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import z3  # noqa: E402

from dsl import U256  # noqa: E402
from subsidies import FORMULAS  # noqa: E402

GENERATED = pathlib.Path(__file__).parent.parent / "test" / "generated"
SPEC = GENERATED / "SubsidyFormulas.sol"
VECTORS = GENERATED / "vectors.txt"

HEADER = """// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Math} from "@oz/utils/math/Math.sol";
"""

CANDIDATES_PER_FORMULA = 3000
VECTORS_PER_OUTCOME = 60
BOUNDARY_TIMEOUT_MS = 5_000
EDGES = [0, 1, 2, 2**64 - 1, 2**128 - 1, 2**128, 2**255, U256 - 1]


def solidity(formulas) -> str:
    library = ["library SubsidyFormulas {", "\n\n".join(f.solidity() for f in formulas), "}"]
    host = ["contract SubsidyFormulasHost {"]
    for i, f in enumerate(formulas):
        if i:
            host.append("")
        host.append(
            f"  function {f.name}(SubsidyFormulas.{f.inputs_struct} memory i) external pure returns (uint256) {{"
        )
        host.append(f"    return SubsidyFormulas.{f.name}(i);")
        host.append("  }")
    host.append("}")
    return HEADER + "\n" + "\n".join(library) + "\n\n" + "\n".join(host) + "\n"


def draw(rng: random.Random, kind: str, drawn: list[int]):
    """A value for one input. Edge values and small values reach the reverts and the selector branches. A value that
    equals another input, or is one off it, reaches more comparisons at their boundary."""
    if kind == "bool":
        return rng.random() < 0.5
    r = rng.random()
    if r < 0.15:
        return rng.choice(EDGES)
    if r < 0.25 and drawn:
        return min(max(rng.choice(drawn) + rng.choice((-1, 0, 1)), 0), U256 - 1)
    if r < 0.45:
        return rng.getrandbits(rng.randint(1, 3))
    if r < 0.9:
        return rng.getrandbits(rng.randint(1, 72))
    return rng.getrandbits(rng.randint(1, 256))


def symbols(formula) -> dict:
    return {p.name: (z3.Bool(p.name) if p.kind == "bool" else z3.Int(p.name)) for p in formula.params}


def model_result(formula, values: dict) -> tuple[bool, int]:
    inputs = {
        p.name: (z3.BoolVal(values[p.name]) if p.kind == "bool" else z3.IntVal(values[p.name])) for p in formula.params
    }
    value, reverts, _, _ = formula.model(inputs)
    reverts = z3.simplify(reverts)
    if z3.is_true(reverts):
        return True, 0
    if not z3.is_false(reverts):
        raise ValueError(f"{formula.name}: the revert condition does not evaluate on {values}")
    value = z3.simplify(value)
    if not z3.is_int_value(value):
        raise ValueError(f"{formula.name}: the value does not evaluate on {values}")
    return False, value.as_long()


def boundary_inputs(formula) -> list[dict]:
    """For each comparison and `min`, inputs that do not revert and put its two sides equal and one apart. Inputs that
    pay come first, so that the comparison is reached rather than skipped by an early return."""
    inputs = symbols(formula)
    value, reverts, _, _ = formula.model(inputs)
    domain = [z3.And(v >= 0, v < U256) for v in inputs.values() if v.sort() == z3.IntSort()]
    found = []
    for a, b in formula.comparisons(inputs):
        for offset in (-1, 0, 1):
            for pays in (value > 0, z3.BoolVal(True)):
                s = z3.Solver()
                s.set("timeout", BOUNDARY_TIMEOUT_MS)
                s.add(*domain, z3.Not(reverts), a == b + offset, pays)
                if s.check() == z3.sat:
                    break
            else:
                continue
            m = s.model()
            values = {}
            for p in formula.params:
                v = m.eval(inputs[p.name], model_completion=True)
                values[p.name] = z3.is_true(v) if p.kind == "bool" else v.as_long()
            found.append(values)
    return found


def line(formula, values: dict) -> tuple[str, str]:
    reverts, value = model_result(formula, values)
    outcome = "reverts" if reverts else ("pays" if value > 0 else "zero")
    signature = f"{formula.name}(({','.join(p.kind for p in formula.params)}))"
    args = "".join(f"{int(values[p.name]):064x}" for p in formula.params)
    return outcome, f"{signature} {'true' if reverts else 'false'} {value} 0x{args}"


def vectors(formulas) -> str:
    lines = []
    for f in formulas:
        boundary = [line(f, values)[1] for values in boundary_inputs(f)]
        if not boundary:
            raise ValueError(f"{f.name}: z3 found no input at the boundary of any comparison")
        rng = random.Random(f.name)
        kept = {"pays": [], "zero": [], "reverts": []}
        for _ in range(CANDIDATES_PER_FORMULA):
            values, drawn = {}, []
            for p in f.params:
                values[p.name] = draw(rng, p.kind, drawn)
                if p.kind != "bool":
                    drawn.append(values[p.name])
            outcome, text = line(f, values)
            if len(kept[outcome]) < VECTORS_PER_OUTCOME:
                kept[outcome].append(text)
        missing = [k for k, v in kept.items() if not v and k not in f.impossible]
        if missing:
            raise ValueError(f"{f.name}: no random input reached {missing}")
        print(f"{f.name}: {len(boundary)} boundary vectors, " + ", ".join(f"{len(v)} {k}" for k, v in kept.items()))
        lines += boundary + kept["pays"] + kept["zero"] + kept["reverts"]
    return "\n".join(lines) + "\n"


def main() -> None:
    formulas = [make() for make in FORMULAS]
    spec = solidity(formulas)
    if "--check" in sys.argv[1:]:
        if not SPEC.exists() or SPEC.read_text() != spec:
            print(f"stale: {SPEC}. Run python3 -I formulas/gen.py and commit the result.", file=sys.stderr)
            sys.exit(1)
        return
    if "--vectors" in sys.argv[1:]:
        VECTORS.write_text(vectors(formulas))
        print(f"wrote {VECTORS}")
        return
    GENERATED.mkdir(parents=True, exist_ok=True)
    SPEC.write_text(spec)
    print(f"wrote {SPEC}")


if __name__ == "__main__":
    main()
