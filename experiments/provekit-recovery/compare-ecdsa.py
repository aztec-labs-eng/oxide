#!/usr/bin/env python3
"""Compare actual hiding proofs for two frontends, with the same ECDSA vectors."""

import copy
import hashlib
import json
import pathlib
import statistics
import subprocess
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parent
CLI = "upstream/target/release-fast/provekit-cli"
ORDERS = {
    "p256": int("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", 16),
    "k1": int("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141", 16),
}
checks = []
measurements = []


def call(name, args, expected=None, measured=False):
    if measured:
        command = [sys.executable, "measure.py", name, *args]
        result = subprocess.run(command, cwd=ROOT, capture_output=True)
        record = json.loads((ROOT / f"results/{name}.json").read_text())
        measurements.append({"name": name, **record})
    else:
        result = subprocess.run(args, cwd=ROOT, capture_output=True)
        (ROOT / f"results/{name}.log").write_bytes(result.stdout + result.stderr)
    if expected is not None:
        passed = result.returncode == (0 if expected else 1)
        checks.append({"name": name, "expected_acceptance": expected, "exit_code": result.returncode, "passed": passed})
        if not passed:
            raise RuntimeError(f"Unexpected result: {name}, exit {result.returncode}")
    elif result.returncode not in (0, 1):
        raise RuntimeError(f"Process failed: {name}, exit {result.returncode}")
    return result.returncode


def write_input(name, values):
    path = ROOT / f"artifacts/{name}.toml"
    path.write_text("\n".join(f"{key} = {json.dumps(value)}" for key, value in values.items()) + "\n")
    return str(path)


def der_integer(raw):
    raw = raw.lstrip(b"\0") or b"\0"
    if raw[0] & 128:
        raw = b"\0" + raw
    return bytes([2, len(raw)]) + raw


def openssl_check(curve, name, values, expected):
    # DER SubjectPublicKeyInfo: ecPublicKey plus the named curve, then SEC1 bytes.
    prefix = "3059301306072a8648ce3d020106082a8648ce3d030107034200" if curve == "p256" else "3056301006072a8648ce3d020106052b8104000a034200"
    (ROOT / "artifacts/vector-key.der").write_bytes(bytes.fromhex(prefix) + b"\x04" + bytes(values["pub_key_x"] + values["pub_key_y"]))
    (ROOT / "artifacts/vector-digest.bin").write_bytes(bytes(values["hashed_message"]))
    sig = bytes(values["signature"])
    integers = der_integer(sig[:32]) + der_integer(sig[32:])
    (ROOT / "artifacts/vector-sig.der").write_bytes(bytes([48, len(integers)]) + integers)
    call(f"ecdsa-{curve}-openssl-{name}", ["openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", "artifacts/vector-key.der", "-in", "artifacts/vector-digest.bin", "-sigfile", "artifacts/vector-sig.der", "-pkeyopt", "digest:sha256"], expected)


def main():
    for curve, standard in [("p256", "secp256r1"), ("k1", "secp256k1")]:
        values = tomllib.loads((ROOT / f"fixtures/{standard}.toml").read_text())
        public = values["hashed_message"] + values["pub_key_x"] + values["pub_key_y"]
        browser = {"inputs": values, "publicInputs": [value.to_bytes(32, "little").hex() for value in public]}
        (ROOT / f"artifacts/library-{curve}-browser-input.json").write_text(json.dumps(browser) + "\n")
        openssl_check(curve, "valid", values, True)
        high_s = copy.deepcopy(values)
        high_s["signature"][32:] = list((ORDERS[curve] - int.from_bytes(bytes(values["signature"][32:]), "big")).to_bytes(32, "big"))
        openssl_check(curve, "high-s", high_s, True)
        for route in ["library", "mavros"]:
            stem = f"{route}-{curve}" + ("-public" if route == "mavros" else "")
            proof = f"artifacts/{stem}-proof.json"
            for i in range(5):
                call(f"compare-{stem}-prove-{i}", [CLI, "prove", "-p", f"artifacts/{stem}.pkp", "-i", f"fixtures/{standard}.toml", "-o", proof], True, True)
                call(f"compare-{stem}-verify-{i}", [CLI, "verify", "-v", f"artifacts/{stem}.pkv", "--proof", proof], True, True)
            decoded = json.loads((ROOT / proof).read_text())
            public = [int.from_bytes(bytes.fromhex(v), "little") for v in decoded["public_inputs"]]
            assert public == values["hashed_message"] + values["pub_key_x"] + values["pub_key_y"]
            for category in ["signature", "digest", "off-curve-key", "zero-r", "zero-s", "r-order", "s-order", "high-s"]:
                bad = copy.deepcopy(values)
                if category == "signature":
                    bad["signature"][0] ^= 1
                elif category == "digest":
                    bad["hashed_message"][0] ^= 1
                elif category == "off-curve-key":
                    bad["pub_key_y"] = [0] * 32
                elif category == "zero-r":
                    bad["signature"][:32] = [0] * 32
                elif category == "zero-s":
                    bad["signature"][32:] = [0] * 32
                elif category == "r-order":
                    bad["signature"][:32] = list(ORDERS[curve].to_bytes(32, "big"))
                elif category == "s-order":
                    bad["signature"][32:] = list(ORDERS[curve].to_bytes(32, "big"))
                else:
                    bad = high_s
                name = f"compare-{stem}-{category}"
                input_path = write_input(name, bad)
                result = call(name + "-prove", [CLI, "prove", "-p", f"artifacts/{stem}.pkp", "-i", input_path, "-o", "artifacts/invalid-ecdsa-proof.json"])
                if result == 0:
                    call(name + "-verify", [CLI, "verify", "-v", f"artifacts/{stem}.pkv", "--proof", "artifacts/invalid-ecdsa-proof.json"], False)
                else:
                    checks.append({"name": name, "expected_acceptance": False, "exit_code": result, "passed": True})
            altered = copy.deepcopy(decoded)
            altered["public_inputs"][0] = (public[0] ^ 1).to_bytes(32, "little").hex()
            (ROOT / "artifacts/altered-ecdsa-proof.json").write_text(json.dumps(altered))
            call(f"compare-{stem}-public-claim", [CLI, "verify", "-v", f"artifacts/{stem}.pkv", "--proof", "artifacts/altered-ecdsa-proof.json"], False)


complete = False
try:
    main()
    complete = True
finally:
    sources = [p for p in (ROOT / "circuits").glob("*secp*/src/main.nr")]
    record = {
        "schema": "oxide.provekit-ecdsa-comparison.v1",
        "backend": json.loads((ROOT / "dependencies.json").read_text())["upstream"]["commit"],
        "configuration": {"hash": "skyscraper", "witness_mode": "zk", "execution": "native CPU", "samples": 5, "public_inputs": "96 byte fields: digest, key x, key y", "occupancy": 1},
        "sources_sha256": {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sources},
        "checks": checks,
        "measurements": measurements,
        "all_passed": complete and all(x["passed"] for x in checks),
        "limits": "Native CLI includes key load and proof serialization. OS child RSS does not establish browser page RAM. Both circuits require low-s; OpenSSL also accepts high-s. These are primitive results, not complete recovery.",
    }
    (ROOT / "results/ecdsa-comparison.json").write_text(json.dumps(record, indent=2) + "\n")
print(f"Passed {len(checks)} checks across four actual proof configurations")
