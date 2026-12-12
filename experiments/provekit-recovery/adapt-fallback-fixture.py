#!/usr/bin/env python3
"""Adapt an existing synthetic fixture without generating new evidence."""

import json
import pathlib
import sys

root = pathlib.Path(__file__).resolve().parent
source = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else root.parent / "gnark-recovery/fixtures/recovery-fallback.json"
fixture = json.loads(source.read_text())
state = fixture["state"]
auth = state["Authorization"]
if int(auth["UsePasskey"]) != 0 or len(state["Notes"]) != 1:
    raise SystemExit("This variant requires one note and fallback authorization")


def point(p):
    return {"x": p["X"], "y": p["Y"]}


def scalar(s):
    return {"lo": s["Lo"], "hi": s["Hi"]}


keys = state["Keys"]
instance = state["Instance"]
note = state["Notes"][0]
inputs = {
    "claim": state["Claim"],
    "tip": state["Tip"],
    "tip_path": state["TipPath"],
    "owner": state["Owner"],
    "key_hashes": [keys[k] for k in ["NpkHash", "OvpkHash", "TpkHash", "MspkHash", "FbpkHash"]],
    "ivpk": point(keys["Ivpk"]),
    "instance": [instance[k] for k in ["ClassID", "Salt", "InitializationHash", "Deployer"]],
    "nhk": scalar(state["Nhk"]),
    "fallback_key": point(auth["FallbackKey"]),
    "sig_s": scalar(auth["S"]),
    "sig_e": scalar(auth["E"]),
    "note": {
        "amount": int(note["Amount"], 0),
        **{out: note[key] for out, key in [
            ("randomness", "Randomness"), ("nonce", "Nonce"), ("index", "Index"),
            ("path", "Path"), ("low_nullifier", "LowNullifier"),
            ("next_nullifier", "NextNullifier"), ("next_index", "NextIndex"),
            ("low_index", "LowIndex"), ("low_path", "LowPath"),
        ]},
    },
}


def toml(v):
    if isinstance(v, dict):
        return "{ " + ", ".join(f"{k} = {toml(x)}" for k, x in v.items()) + " }"
    if isinstance(v, list):
        return "[" + ", ".join(toml(x) for x in v) + "]"
    return json.dumps(v)


destination = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else root / "artifacts/fallback-input.toml"
destination.parent.mkdir(exist_ok=True)
destination.write_text("\n".join(f"{k} = {toml(v)}" for k, v in inputs.items()) + "\n")
print(destination)
