#!/usr/bin/env python3
"""Compare the fallback recovery proof with the prior enclave-labelled fixtures."""

import copy
import argparse
import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--compatible", action="store_true")
args = parser.parse_args()
CLI = ROOT / ("artifacts/recursive-noir26-src/target/release-fast/provekit-cli" if args.compatible else "upstream/target/release-fast/provekit-cli")
CASE = "recovery-compatible" if args.compatible else "recovery-fallback"
PREFIX = "compatible-" if args.compatible else ""
checks = []


def call(name, arguments):
    result = subprocess.run(list(map(str, arguments)), cwd=ROOT, capture_output=True)
    (ROOT / f"results/{PREFIX}{name}.log").write_bytes(result.stdout + result.stderr)
    if result.returncode not in (0, 1):
        raise RuntimeError(f"Process failure in {name}: {result.returncode}")
    return result.returncode


def prove(inputs, proof):
    if args.compatible:
        return [CLI, "prove", f"artifacts/{CASE}.pkp", inputs, "--out", proof]
    return [CLI, "prove", "-p", f"artifacts/{CASE}.pkp", "-i", inputs, "-o", proof]


def verify(proof):
    if args.compatible:
        return [CLI, "verify", f"artifacts/{CASE}.pkv", proof]
    return [CLI, "verify", "-v", f"artifacts/{CASE}.pkv", "--proof", proof]


complete = False
try:
    for path in sorted((ROOT.parent / "gnark-recovery/fixtures").glob("recovery*fallback.json")):
        fixture = json.loads(path.read_text())
        reference = fixture.get("reference")
        if reference is None:
            assert path.name == "recovery-fallback.json", "Missing expected result"
            accepted = True
        else:
            accepted = reference["accepted"]
        name = PREFIX + path.stem
        inputs = ROOT / f"artifacts/{name}-check.toml"
        subprocess.run([sys.executable, str(ROOT / "adapt-recovery-fixture.py"), str(path), str(inputs)], check=True, capture_output=True)
        proof = ROOT / f"artifacts/{name}-check-proof.json"
        result = call(f"check-{name}-prove", prove(inputs, proof))
        verified = result == 0 and call(f"check-{name}-verify", verify(proof)) == 0
        checks.append({"name": name, "expected_acceptance": accepted, "accepted": verified, "passed": verified == accepted, "fixture_sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
        assert verified == accepted, name
    proof = json.loads((ROOT / f"artifacts/{CASE}-proof.json").read_text())
    assert len(proof["public_inputs"]) == 28
    for i in range(28):
        altered = copy.deepcopy(proof)
        value = int.from_bytes(bytes.fromhex(altered["public_inputs"][i]), "little") ^ 1
        altered["public_inputs"][i] = value.to_bytes(32, "little").hex()
        path = ROOT / f"artifacts/{PREFIX}altered-recovery-proof.json"
        path.write_text(json.dumps(altered))
        result = call(f"check-recovery-claim-{i}", verify(path))
        checks.append({"name": f"public-claim-{i}", "passed": result == 1})
        assert result == 1
    fixture = json.loads((ROOT.parent / "gnark-recovery/fixtures/recovery-fallback.json").read_text())
    fixture["registry"] = "0x8"
    path = ROOT / "artifacts/wrong-registry-fixture.json"
    path.write_text(json.dumps(fixture))
    result = call("check-recovery-registry", [sys.executable, ROOT / "adapt-recovery-fixture.py", path, ROOT / "artifacts/wrong-registry.toml"])
    checks.append({"name": "registry-assembly", "passed": result == 1})
    assert result == 1
    complete = True
finally:
    (ROOT / f"results/{PREFIX}recovery-checks.json").write_text(json.dumps({"scope": "one occupied note, fallback authorization, all bounded creation evidence; no passkey; inner proof checks", "configuration": CASE, "all_passed": complete and all(x["passed"] for x in checks), "checks": checks}, indent=2) + "\n")
print(f"Passed {len(checks)} recovery checks")
