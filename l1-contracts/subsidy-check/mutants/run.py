"""The mutation test of the subsidy check: it applies each mutant of mutants.json to the subsidy source, runs check.sh
once for each fuzz seed, and fails when the check does not catch a mutant with each seed.

A non-gap test that fails is a catch: a fixed test, or a fuzz test with a counterexample. A failing gap test alone
means that the mutant moved a known gap, not that the check caught it. A run that writes no forge results is a tool
failure. Each mutant is restored in a `finally`.

It edits the source of the worktree that holds it, so run no other forge command in that worktree at the same time:

python3 -I l1-contracts/subsidy-check/mutants/run.py --out <dir> [--only 1,2] [--seeds 3]
python3 -I l1-contracts/subsidy-check/mutants/run.py --summary <dir>    prints the table of results.md
"""

import argparse
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
CHECK = HERE.parent
L1 = CHECK.parent
SEEDS = ("0x1", "0x2", "0x3")

sys.path.insert(0, str(CHECK))

import registry  # noqa: E402


def apply(mutant: dict) -> tuple[pathlib.Path, str]:
    path = L1 / mutant["file"]
    original = path.read_text()
    if original.count(mutant["old"]) != 1:
        raise SystemExit(f"mutant {mutant['id']}: its old text is not in {path} exactly once")
    path.write_text(original.replace(mutant["old"], mutant["new"]))
    return path, original


def gap_tests() -> set[str]:
    return {g.test for e in registry.SUBSIDIES.values() if isinstance(e, registry.Tested) for g in e.gaps}


def run_check(seeds: tuple[str, ...]) -> list[dict]:
    runs = []
    for seed in seeds:
        shutil.rmtree(L1 / "cache" / "fuzz", ignore_errors=True)
        shutil.rmtree(L1 / "cache" / "invariant", ignore_errors=True)
        with tempfile.TemporaryDirectory() as work:
            results = pathlib.Path(work) / "results.json"
            start = time.time()
            proc = subprocess.run(
                [str(CHECK / "check.sh"), "--results", str(results), "--fuzz-seed", seed],
                cwd=L1.parent,
                capture_output=True,
                text=True,
            )
            text = results.read_text() if results.exists() else ""
        try:
            raw = json.loads(text)
        except json.JSONDecodeError:
            raw = None
        runs.append({"seed": seed, "seconds": round(time.time() - start, 1), "raw": raw, "log": proc.stderr[-3000:]})
    (L1 / "cache" / "test-failures").unlink(missing_ok=True)
    return runs


def classify(runs: list[dict], gaps: set[str]) -> dict:
    seeds = []
    for run in runs:
        if run["raw"] is None:
            seeds.append({"seed": run["seed"], "outcome": "tool failure", "log": run["log"]})
            continue
        fixed, fuzz, gap = [], [], []
        for suite_id, suite in run["raw"].items():
            for signature, test in suite["test_results"].items():
                if test["status"] != "Failure":
                    continue
                test_id = f"{suite_id}.{signature.partition('(')[0]}"
                if test_id in gaps:
                    gap.append(test_id)
                elif "Fuzz" in test["kind"]:
                    fuzz.append(test_id)
                else:
                    fixed.append(test_id)
        outcome = "caught" if fixed or fuzz else "gap moved" if gap else "survived"
        seeds.append({"seed": run["seed"], "outcome": outcome, "fixed": fixed, "fuzz": fuzz, "gaps": gap,
                      "seconds": run["seconds"]})  # fmt: skip
    outcomes = {s["outcome"] for s in seeds}
    if outcomes == {"caught"}:
        outcome = "caught"
    elif "caught" in outcomes:
        outcome = f"caught by {sum(s['outcome'] == 'caught' for s in seeds)} of {len(seeds)} seeds"
    else:
        outcome = "/".join(sorted(outcomes))
    return {"outcome": outcome, "seeds": seeds}


def summary(out: pathlib.Path) -> str:
    """The table of results.md: for each mutant, the fixed tests that fail with every seed, and the fuzz tests that
    fail with each seed."""
    rows = [
        "| # | Mutant | Result | Fixed tests that fail | Fuzz tests that fail, by seed |",
        "| ---: | --- | --- | ---: | ---: |",
    ]
    for path in sorted(out.glob("[0-9][0-9].json")):
        r = json.loads(path.read_text())
        mutant, result = r["mutant"], r["result"]
        seeds = result.get("seeds", [])
        fixed = min((len(s.get("fixed", [])) for s in seeds), default=0)
        fuzz = "/".join(str(len(s.get("fuzz", []))) for s in seeds)
        rows.append(f"| {mutant['id']} | {mutant['what']} | {result['outcome']} | {fixed} | {fuzz} |")
    return "\n".join(rows) + "\n"


def main() -> int:
    if sys.argv[1:2] == ["--summary"]:
        print(summary(pathlib.Path(sys.argv[2])), end="")
        return 0
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=pathlib.Path, required=True)
    parser.add_argument("--only", default="")
    parser.add_argument("--seeds", type=int, default=len(SEEDS))
    args = parser.parse_args()
    mutants = json.loads((HERE / "mutants.json").read_text())["mutants"]
    if args.only:
        wanted = {int(i) for i in args.only.split(",")}
        mutants = [m for m in mutants if m["id"] in wanted]
    args.out.mkdir(parents=True, exist_ok=True)
    gaps = gap_tests()
    missed = []
    for mutant in mutants:
        path, original = apply(mutant)
        try:
            result = classify(run_check(SEEDS[: args.seeds]), gaps)
        finally:
            path.write_text(original)
        (args.out / f"{mutant['id']:02d}.json").write_text(json.dumps({"mutant": mutant, "result": result}, indent=2))
        print(f"{mutant['id']:2d} {result['outcome']:28s} {mutant['what']}", flush=True)
        if result["outcome"] != "caught":
            missed.append(mutant["id"])
    if missed:
        print(f"the subsidy check does not catch each of these mutants with each seed: {missed}", file=sys.stderr)
    return 1 if missed else 0


if __name__ == "__main__":
    sys.exit(main())
