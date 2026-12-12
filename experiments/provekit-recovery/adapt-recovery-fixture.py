#!/usr/bin/env python3
"""Bind the registry and add the unchanged historical evidence to a fallback input."""

import json
import pathlib
import re
import subprocess
import sys
import tomllib

root = pathlib.Path(__file__).resolve().parent
source = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else root.parent / "gnark-recovery/fixtures/recovery-fallback.json"
destination = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else root / "artifacts/recovery-fallback-input.toml"
fixture = json.loads(source.read_text())
if int(fixture["registry"], 0) != 7:
    raise SystemExit("Registry does not match the experimental circuit constant")
subprocess.run([sys.executable, str(root / "adapt-fallback-fixture.py"), str(source), str(destination)], check=True, capture_output=True)
inputs = tomllib.loads(destination.read_text())
evidence = {}
for key, value in fixture["evidence"][0].items():
    name = re.sub(r"(?<!^)(?=[A-Z])", "_", key).lower()
    integer = lambda v: int(v, 0) if isinstance(v, str) else v
    if name in ["tx_depth", "n_tee", "n_required", "n_withdrawals"]:
        value = integer(value)
    elif name in ["log_lengths", "signature_r", "signature_s"]:
        value = list(map(integer, value))
    elif name == "is_tip":
        value = bool(integer(value))
    evidence[name] = value
inputs["evidence"] = evidence


def toml(value):
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{k} = {toml(v)}" for k, v in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(map(toml, value)) + "]"
    return json.dumps(value)


destination.write_text("\n".join(f"{key} = {toml(value)}" for key, value in inputs.items()) + "\n")
destination.with_suffix(".json").write_text(json.dumps({"inputs": inputs, "publicInputs": [int(v, 0).to_bytes(32, "little").hex() for v in inputs["claim"]]}))
print(destination)
