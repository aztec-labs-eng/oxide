#!/usr/bin/env python3
"""Run compatibility gates, preserving failures instead of accepting another mode."""

import json
import pathlib
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parent
checks = []


def run(name, command, expected_code, message=None):
    process = subprocess.run([sys.executable, "measure.py", name, *command], cwd=root, stdout=subprocess.PIPE, text=True)
    log = (root / "results" / f"{name}.log").read_text()
    reproduced = process.returncode == expected_code and (message is None or message in log)
    checks.append({"name": name, "expected_exit_code": expected_code, "observed_exit_code": process.returncode, "expected_message": message, "reproduced": reproduced})
    print(f"{name}: {'expected result' if reproduced else 'UNEXPECTED RESULT'}")
    return reproduced


v1 = "upstream-v1/target/release-fast/provekit-cli"
main = "upstream/target/release-fast/provekit-cli"
run("saved-browser-proof-verify", [v1, "verify", "-v", "fixtures/smoke.pkv", "--proof", "fixtures/smoke-proof.json"], 1, "Sumcheck equality assertion failed")
run("native-control-prove", [v1, "prove", "-p", "fixtures/smoke.pkp", "-i", "smoke/Prover.toml", "-o", "artifacts/native-control.json"], 0)
run("native-control-verify", [v1, "verify", "-v", "fixtures/smoke.pkv", "--proof", "artifacts/native-control.json"], 0)
if run("saved-browser-proof-export", [v1, "generate-gnark-inputs", "fixtures/smoke.pkp", "fixtures/smoke-proof.json", "--params", "artifacts/reproduced-params.json", "--r1cs", "artifacts/reproduced-r1cs.json"], 0):
    run("saved-browser-proof-wrap", ["artifacts/wrap-v1", "--config", "artifacts/reproduced-params.json", "--r1cs", "artifacts/reproduced-r1cs.json"], 1, "deferred array too short: expected at least 5 elements, got 0")
run("main-export-rejection", [main, "generate-gnark-inputs", "fixtures/smoke.pkv", "fixtures/smoke-proof.json"], 1, "gnark parameter export is not supported with the zook witness commitment")
for variant, executable, diagnostic in [
    ("v1", "upstream-v1/target/release/oxide-provekit-compatibility", "BLACKBOX::MULTI_SCALAR_MUL"),
    ("main", "upstream/target/release/oxide-provekit-main-compatibility", "BLACKBOX::EMBEDDED_CURVE_ADD"),
]:
    run(f"refund-{variant}-rejection", [executable, "../../noir-projects/frozen_notes_refund/target/frozen_notes_refund.json"], 101, diagnostic)

report = {"schema": "oxide.provekit-reproduction.v1", "checks": checks, "all_expected_results_reproduced": all(check["reproduced"] for check in checks), "recovery_acceptance": "fail_integration_gate"}
(root / "results/reproduction.json").write_text(json.dumps(report, indent=2) + "\n")
if not report["all_expected_results_reproduced"]:
    raise SystemExit(1)
