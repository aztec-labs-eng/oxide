#!/usr/bin/env python3
"""Check actual recovery wrappers, including all 28 fields in Groth16 verification."""

import argparse
import base64
import copy
import concurrent.futures
import http.client
import importlib.util
import json
import pathlib
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("wrapper_service", ROOT / "wrapper-service.py")
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--http", action="store_true")
args = parser.parse_args()
manifest = service.load_manifest(ROOT / "artifacts/wrapper-recovery-manifest.json")
request = service.decode((ROOT / "artifacts/wrapper-recovery-request.json").read_bytes())
response = (ROOT / "artifacts/recovery-compatible-response.json").read_bytes()
wrapper = service.checked_file(manifest, "wrapper_binary")
checks = []
complete = False
canary = "PRIVATE_RECOVERY_CANARY_784322"


def rejected(name, operation):
    try:
        operation()
    except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired):
        checks.append({"name": name, "passed": True})
        return
    raise AssertionError(name)


def post(payload, measured=False):
    if measured:
        connection = http.client.HTTPConnection("127.0.0.1", 8766, timeout=service.OPERATION_TIMEOUT + 120)
        started = time.monotonic()
        try:
            connection.request("POST", "/wrap", body=payload, headers={"Content-Type": "application/json"})
            sent = time.monotonic()
            response = connection.getresponse()
            body = response.read()
            return response.status, body, {"connect_upload_ms": (sent - started) * 1000, "wait_download_ms": (time.monotonic() - sent) * 1000}
        finally:
            connection.close()
    operation = urllib.request.Request("http://127.0.0.1:8766/wrap", data=payload, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(operation, timeout=service.OPERATION_TIMEOUT + 120) as result:
            return result.status, result.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


try:
    service.verify_response(manifest, request, response)
    checks.append({"name": "valid-browser-recovery-wrapper", "passed": True})
    compatible = copy.deepcopy(manifest["files"])
    compatible["inner_binary"]["sha256"] = "a" * 64
    compatible["wrapper_binary"]["sha256"] = "b" * 64
    assert service.statement_identity(manifest["protocol_parameters"], 28, compatible) == manifest["circuit_id"]
    checks.append({"name": "statement-identity-independent-of-operator-binary", "passed": True})
    with tempfile.TemporaryDirectory(dir=ROOT / "artifacts") as temporary:
        work = pathlib.Path(temporary)
        for index in range(28):
            bad = copy.deepcopy(request)
            changed = (int(bad["public_claim"][index]) + 1) % service.FIELD
            bad["public_claim"][index] = str(changed)
            bad["proof"]["public_inputs"][index] = changed.to_bytes(32, "little").hex()
            service.validate_request(bad, manifest)
            claim_path = work / "claim.json"
            claim_path.write_text(json.dumps(bad["public_claim"]))
            commitment = subprocess.check_output([wrapper, "claim-commitment", claim_path], text=True).strip()
            altered = json.loads(response)
            altered["public_input"] = commitment
            response_path = work / "response.json"
            response_path.write_text(json.dumps(altered))
            result = subprocess.run([wrapper, "verify-response", service.checked_file(manifest, "wrapper_vk"), response_path, claim_path], capture_output=True, text=True)
            # The metadata and canonical encodings are valid. Require rejection
            # by the pairing verifier, not merely a mismatched response label.
            assert result.returncode != 0 and "pairing" in result.stderr.lower(), (index, result.stderr)
            checks.append({"name": f"groth16-public-field-{index}", "passed": True})

    for name in ["unknown-circuit", "mismatched-claim", "witness-upload", "caller-artifact-url", "bad-proof-fields", "noncanonical-claim"]:
        bad = copy.deepcopy(request)
        if name == "unknown-circuit":
            bad["circuit_id"] = "0" * 64
        elif name == "mismatched-claim":
            bad["public_claim"][0] = str((int(bad["public_claim"][0]) + 1) % service.FIELD)
        elif name == "witness-upload":
            bad["witness"] = canary
        elif name == "caller-artifact-url":
            bad["vk_url"] = "http://invalid.example/key"
        elif name == "noncanonical-claim":
            bad["public_claim"][0] = "00"
        else:
            bad["proof"]["private_key"] = canary
        rejected(name, lambda: service.validate_request(bad, manifest))
        if args.http:
            code, body = post(json.dumps(bad).encode())
            assert code == 400 and canary.encode() not in body, name
    rejected("duplicate-json-keys", lambda: service.decode(b'{"circuit_id":"a","circuit_id":"b"}'))
    rejected("malformed-response", lambda: service.verify_response(manifest, request, b'{}'))
    rejected("duplicate-response-fields", lambda: service.verify_response(manifest, request, b'{"proof":"x","proof":"y","public_input":"0"}'))
    rejected("trailing-response", lambda: service.verify_response(manifest, request, response + b'{}'))
    altered = json.loads(response)
    proof = bytearray(base64.b64decode(altered["proof"]))
    proof[-1] ^= 1
    altered["proof"] = base64.b64encode(proof).decode()
    rejected("corrupt-groth16-proof", lambda: service.verify_response(manifest, request, json.dumps(altered).encode()))
    altered = json.loads(response)
    altered["proof"] = base64.b64encode(base64.b64decode(altered["proof"]) + b'\x00').decode()
    rejected("padded-groth16-proof", lambda: service.verify_response(manifest, request, json.dumps(altered).encode()))
    wrong = copy.deepcopy(manifest)
    wrong["files"]["wrapper_vk"] = service.load_manifest(ROOT / "artifacts/wrapper-smoke-manifest.json")["files"]["wrapper_vk"]
    rejected("actual-other-wrapper-key", lambda: service.verify_response(wrong, request, response))
    inner = service.checked_file(manifest, "inner_binary")
    result = subprocess.run([inner, "verify", ROOT / "artifacts/recursive-smoke.pkv", ROOT / "artifacts/browser-recovery-compatible-proof.json"], capture_output=True)
    assert result.returncode != 0
    checks.append({"name": "actual-other-inner-key", "passed": True})
    rejected("service-unavailable", lambda: urllib.request.urlopen("http://127.0.0.1:1/wrap", timeout=1))
    if args.http:
        bad = copy.deepcopy(request)
        other = service.decode((ROOT / "artifacts/recursive-smoke-proof.json").read_bytes())
        bad["proof"]["whir_r1cs_proof"] = other["whir_r1cs_proof"]
        service.validate_request(bad, manifest)
        code, _ = post(json.dumps(bad).encode())
        assert code == 400
        checks.append({"name": "http-other-circuit-transcript", "passed": True})
        # A separately randomized, browser-generated proof exercises the same
        # pinned circuit and outer keys through the HTTP service.
        second = copy.deepcopy(request)
        second["proof"] = service.decode((ROOT / "artifacts/browser-recovery-compatible-service-proof.json").read_bytes())
        assert second["proof"] != request["proof"]
        payload = json.dumps(second).encode()
        assert set(second) == {"circuit_id", "public_claim", "proof"}
        assert canary.encode() not in payload
        started = time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(post, payload, True)
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                time.sleep(0.1)
                busy_status, _ = post(b"{}")
                if busy_status == 503:
                    break
                assert busy_status == 400
            assert busy_status == 503
            checks.append({"name": "concurrent-request-rejected-503", "passed": True})
            code, result, timing = future.result()
        elapsed = (time.monotonic() - started) * 1000
        assert code == 200, f"HTTP wrap failed: {code}"
        service.verify_response(manifest, second, result)
        (ROOT / "artifacts/wrapper-recovery-http-response.json").write_bytes(result)
        checks.append({"name": "http-independent-recovery-proof-same-key", "passed": True, "inner_source": "desktop CPU WASM", "elapsed_ms": elapsed, **timing, "request_bytes": len(payload), "response_bytes": len(result), "public_claim_fields": 28, "top_level_request_fields": sorted(second)})
        log_path = ROOT / "results/wrapper-recovery-server.log"
        if log_path.exists():
            logs = log_path.read_text()
            assert canary not in logs and '"narg_string"' not in logs and '"hints"' not in logs and '"public_claim"' not in logs
            checks.append({"name": "service-logs-exclude-request-bodies-and-canary", "passed": True})
    complete = True
finally:
    suffix = "http" if args.http else "local"
    (ROOT / f"results/recovery-wrapper-checks-{suffix}.json").write_text(json.dumps({"scope": "actual bounded one-note fallback recovery wrapper", "all_passed": complete and all(x["passed"] for x in checks), "checks": checks}, indent=2) + "\n")
print(f"Passed {len(checks)} recovery wrapper checks")
