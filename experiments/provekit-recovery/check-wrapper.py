#!/usr/bin/env python3
"""Exercise the actual local wrapper and reject substituted data at its boundary."""

import copy
import importlib.util
import json
import pathlib
import subprocess
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("wrapper_service", ROOT / "wrapper-service.py")
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)
manifest = service.load_manifest(ROOT / "artifacts/wrapper-smoke-manifest.json")
request = service.decode((ROOT / "artifacts/wrapper-smoke-request.json").read_bytes())
response = (ROOT / "artifacts/wrapper-smoke-response.json").read_bytes()
checks = []


def rejected(name, operation):
    try:
        operation()
    except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired):
        checks.append({"name": name, "passed": True})
        return
    raise AssertionError(name)


def post(payload):
    operation = urllib.request.Request("http://127.0.0.1:8766/wrap", data=payload, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(operation, timeout=600) as result:
            return result.status, result.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


complete = False
try:
    service.verify_response(manifest, request, response)
    checks.append({"name": "local-valid-wrapper", "passed": True})
    for name in ["unknown-circuit", "mismatched-claim", "witness-upload", "caller-artifact-url", "bad-proof-fields"]:
        bad = copy.deepcopy(request)
        if name == "unknown-circuit":
            bad["circuit_id"] = "0" * 64
        elif name == "mismatched-claim":
            bad["public_claim"][0] = "10"
        elif name == "witness-upload":
            bad["witness"] = "PRIVATE_RECOVERY_CANARY_784322"
        elif name == "caller-artifact-url":
            bad["vk_url"] = "http://invalid.example/key"
        else:
            bad["proof"]["private_key"] = "PRIVATE_RECOVERY_CANARY_784322"
        code, body = post(json.dumps(bad).encode())
        assert code == 400 and b"CANARY" not in body, name
        checks.append({"name": name, "passed": True, "http_status": code})
    code, _ = post(b'{"circuit_id":"a","circuit_id":"b"}')
    assert code == 400
    checks.append({"name": "duplicate-json-keys", "passed": True})
    wrong_key = copy.deepcopy(manifest)
    wrong_key["files"]["wrapper_vk"]["sha256"] = "0" * 64
    rejected("wrong-wrapper-key-pin", lambda: service.verify_response(wrong_key, request, response))
    rejected("malformed-response", lambda: service.verify_response(manifest, request, b'{}'))
    bad_response = json.loads(response)
    bad_response["public_input"] = "1"
    rejected("substituted-response-claim", lambda: service.verify_response(manifest, request, json.dumps(bad_response).encode()))
    bad_response = json.loads(response)
    import base64
    proof_bytes = bytearray(base64.b64decode(bad_response["proof"]))
    proof_bytes[-1] ^= 1
    bad_response["proof"] = base64.b64encode(proof_bytes).decode()
    rejected("corrupt-groth16-proof", lambda: service.verify_response(manifest, request, json.dumps(bad_response).encode()))
    rejected("service-unavailable", lambda: urllib.request.urlopen("http://127.0.0.1:1/wrap", timeout=1))

    # Make a second independent hiding proof. The same outer key must accept it.
    subprocess.run([str(service.INNER), "prove", "artifacts/recursive-smoke.pkp", "smoke/Prover.toml", "--out", "artifacts/recursive-smoke-proof-second.json"], cwd=ROOT, check=True, capture_output=True)
    second = copy.deepcopy(request)
    second["proof"] = service.decode((ROOT / "artifacts/recursive-smoke-proof-second.json").read_bytes())
    payload = json.dumps(second).encode()
    started = time.monotonic()
    code, result = post(payload)
    elapsed = (time.monotonic() - started) * 1000
    assert code == 200, f"HTTP wrap failed: {code}"
    service.verify_response(manifest, second, result)
    (ROOT / "artifacts/wrapper-http-response.json").write_bytes(result)
    checks.append({"name": "http-second-proof-same-key", "passed": True, "elapsed_ms": elapsed, "request_bytes": len(payload), "response_bytes": len(result), "public_claim_fields": len(second["public_claim"]), "top_level_request_fields": sorted(second)})
    complete = True
finally:
    (ROOT / "results/wrapper-checks.json").write_text(json.dumps({"scope": "native smoke wrapper; not wrapped recovery", "all_passed": complete and all(x["passed"] for x in checks), "checks": checks}, indent=2) + "\n")
print(f"Passed {len(checks)} wrapper checks")
