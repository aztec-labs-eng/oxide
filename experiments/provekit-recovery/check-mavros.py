#!/usr/bin/env python3
"""Check actual proofs for the experimental Mavros statement and P-256 primitive."""

import copy
import json
import pathlib
import subprocess
import tomllib

root = pathlib.Path(__file__).resolve().parent
cli = root / "upstream/target/release-fast/provekit-cli"
checks = []
complete = False


def run(name, arguments, accepted):
    output = subprocess.run([str(cli), *map(str, arguments)], cwd=root, capture_output=True)
    (root / f"results/{name}.log").write_bytes(output.stdout + output.stderr)
    ok = output.returncode in (0, 1) if accepted is None else output.returncode == (0 if accepted else 1)
    checks.append({"name": name, "expected_acceptance": accepted, "exit_code": output.returncode, "passed": ok})
    if not ok:
        raise RuntimeError(f"Unexpected result: {name}, exit {output.returncode}")
    return output.returncode


def toml(value):
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{key} = {toml(v)}" for key, v in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(map(toml, value)) + "]"
    return json.dumps(value)


def write_input(path, values):
    path.write_text("\n".join(f"{key} = {toml(v)}" for key, v in values.items()) + "\n")


try:
    run("mavros-check-valid-fallback", ["verify", "-v", "artifacts/fallback.pkv", "--proof", "artifacts/fallback-proof.json"], True)
    proof = json.loads((root / "artifacts/fallback-proof.json").read_text())
    fixture = json.loads((root.parent / "gnark-recovery/fixtures/recovery-fallback.json").read_text())
    actual = [int.from_bytes(bytes.fromhex(v), "little") for v in proof["public_inputs"]]
    expected = [int(v, 0) for v in fixture["state"]["Claim"]]
    assert actual == expected and len(actual) == 28
    for i in range(28):
        altered = copy.deepcopy(proof)
        altered["public_inputs"][i] = (actual[i] ^ 1).to_bytes(32, "little").hex()
        path = root / "artifacts/altered-claim.json"
        path.write_text(json.dumps(altered))
        run(f"mavros-check-claim-{i}", ["verify", "-v", "artifacts/fallback.pkv", "--proof", path], False)

    inputs = tomllib.loads((root / "artifacts/fallback-input.toml").read_text())
    for category in ["owner", "nhk", "signature", "note_path", "spent", "amount"]:
        mutated = copy.deepcopy(inputs)
        if category == "owner":
            mutated["owner"] = "1"
        elif category == "nhk":
            mutated["nhk"]["lo"] = "6"
        elif category == "signature":
            mutated["sig_e"]["lo"] = "1"
        elif category == "note_path":
            mutated["note"]["path"][0] = "1"
        elif category == "spent":
            mutated["note"]["low_nullifier"] = mutated["claim"][8]
        elif category == "amount":
            mutated["note"]["amount"] += 1
        path = root / "artifacts/invalid-input.toml"
        write_input(path, mutated)
        result = run(f"mavros-check-{category}-prove", ["prove", "-p", "artifacts/fallback.pkp", "-i", path, "-o", "artifacts/invalid-proof.json"], None)
        if result == 0:
            run(f"mavros-check-{category}-verify", ["verify", "-v", "artifacts/fallback.pkv", "--proof", "artifacts/invalid-proof.json"], False)

    run("mavros-check-valid-p256", ["verify", "-v", "artifacts/p256.pkv", "--proof", "artifacts/p256-proof.json"], True)
    p256 = tomllib.loads((root / "upstream-mavros/noir_tests/ecdsa_secp256r1_constrained/Prover.toml").read_text())
    p256["signature"][0] ^= 1
    path = root / "artifacts/invalid-p256.toml"
    write_input(path, p256)
    result = run("mavros-check-invalid-p256-prove", ["prove", "-p", "artifacts/p256.pkp", "-i", path, "-o", "artifacts/invalid-p256-proof.json"], None)
    if result == 0:
        run("mavros-check-invalid-p256-verify", ["verify", "-v", "artifacts/p256.pkv", "--proof", "artifacts/invalid-p256-proof.json"], False)
    complete = True
finally:
    (root / "results/mavros-checks.json").write_text(json.dumps({
        "scope": "native fallback state-only proof and constrained P-256 primitive; not complete recovery",
        "checks": checks,
        "all_passed": complete and all(check["passed"] for check in checks),
    }, indent=2) + "\n")
print(f"Passed {len(checks)} checks")
