#!/usr/bin/env python3
"""Local experimental proof-only wrapper. Setup and artifacts are development-only."""

import argparse
import base64
import hashlib
import http.server
import json
import os
import pathlib
import re
import resource
import subprocess
import tempfile
import threading
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
INNER = ROOT / "upstream-recursive/target/release-fast/provekit-cli"
WRAPPER = ROOT / "artifacts/wrap-service"
FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617
MAX_REQUEST = 16_000_000
OPERATION_TIMEOUT = 1800
DYNAMIC = {"narg_string", "narg_string_len", "hints", "hints_len", "public_inputs"}


def digest(path):
    with pathlib.Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def decode(data):
    if len(data) > MAX_REQUEST:
        raise ValueError("request too large")
    return json.loads(data, object_pairs_hook=unique_pairs)


def parameters(config):
    return {key: value for key, value in config.items() if key not in DYNAMIC}


def statement_identity(protocol_parameters, public_input_count, files):
    binding = {"protocol_parameters": protocol_parameters, "public_input_count": public_input_count, "files": {name: files[name]["sha256"] for name in ["inner_vk", "r1cs", "wrapper_vk"]}}
    return hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()


def checked_file(manifest, name):
    item = manifest["files"][name]
    path = pathlib.Path(item["path"])
    if not path.is_absolute() or digest(path) != item["sha256"]:
        raise ValueError("pinned artifact mismatch")
    return path


def load_manifest(path, server=False):
    manifest = decode(pathlib.Path(path).read_bytes())
    if manifest["schema"] != "oxide.provekit-wrapper.v1" or not manifest["development_setup"]:
        raise ValueError("unsupported manifest")
    if manifest.get("identity") == "public-statement-v2" and manifest["circuit_id"] != statement_identity(manifest["protocol_parameters"], manifest["public_input_count"], manifest["files"]):
        raise ValueError("statement identity mismatch")
    names = manifest["files"] if server else ["wrapper_vk"]
    for name in names:
        checked_file(manifest, name)
    return manifest


def validate_request(request, manifest):
    if not isinstance(request, dict) or set(request) != {"circuit_id", "public_claim", "proof"}:
        raise ValueError("unsupported request fields")
    if request["circuit_id"] != manifest["circuit_id"]:
        raise ValueError("unknown circuit")
    claim = request["public_claim"]
    if not isinstance(claim, list) or len(claim) != manifest["public_input_count"]:
        raise ValueError("wrong public-input layout")
    for field in claim:
        if not isinstance(field, str) or not re.fullmatch(r"0|[1-9][0-9]{0,76}", field) or int(field) >= FIELD:
            raise ValueError("noncanonical public input")
    proof = request["proof"]
    if not isinstance(proof, dict) or set(proof) != {"public_inputs", "whir_r1cs_proof"}:
        raise ValueError("unsupported proof fields")
    expected = [int(field).to_bytes(32, "little").hex() for field in claim]
    if proof["public_inputs"] != expected:
        raise ValueError("proof and claim differ")
    transcript = proof["whir_r1cs_proof"]
    if not isinstance(transcript, dict) or set(transcript) != {"narg_string", "hints"}:
        raise ValueError("unsupported transcript fields")
    for value in transcript.values():
        if not isinstance(value, str) or not value:
            raise ValueError("empty transcript")
        base64.b64decode(value, validate=True)


def run(command, cwd, environment=None):
    # Do not return prover logs to the remote caller. The request has no application witness.
    started = time.monotonic()
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    result = subprocess.run(list(map(str, command)), cwd=cwd, env=environment, capture_output=True, timeout=OPERATION_TIMEOUT)
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    phases = {name: int(milliseconds) for name, milliseconds in re.findall(rb"^OXIDE_PHASE ([a-z_]+) ([0-9]+)$", result.stdout, re.MULTILINE)}
    print(json.dumps({"operation": pathlib.Path(command[0]).name, "elapsed_ms": (time.monotonic() - started) * 1000, "exit_code": result.returncode, "user_cpu_seconds": after.ru_utime - before.ru_utime, "system_cpu_seconds": after.ru_stime - before.ru_stime, "children_maxrss_os_value": after.ru_maxrss, "phases_ms": {name.decode(): value for name, value in phases.items()}}), flush=True)
    if result.returncode:
        raise ValueError("proof operation failed")


def verify_response(manifest, request, response):
    validate_request(request, manifest)
    decoded = decode(response)
    if not isinstance(decoded, dict) or set(decoded) != {"proof", "public_input"}:
        raise ValueError("unsupported response fields")
    with tempfile.TemporaryDirectory(dir=ROOT / "artifacts") as temporary:
        work = pathlib.Path(temporary)
        (work / "response.json").write_bytes(response)
        (work / "claim.json").write_text(json.dumps(request["public_claim"]))
        wrapper = checked_file(manifest, "wrapper_binary") if "wrapper_binary" in manifest["files"] else WRAPPER
        run([wrapper, "verify-response", checked_file(manifest, "wrapper_vk"), work / "response.json", work / "claim.json"], work)


def wrap(manifest, request):
    validate_request(request, manifest)
    start = time.monotonic()
    with tempfile.TemporaryDirectory(dir=ROOT / "artifacts") as temporary:
        work = pathlib.Path(temporary)
        proof = work / "proof.json"
        proof.write_text(json.dumps(request["proof"]))
        key = checked_file(manifest, "inner_vk")
        inner = checked_file(manifest, "inner_binary") if "inner_binary" in manifest["files"] else INNER
        run([inner, "verify", key, proof], work)
        run([inner, "generate-gnark-inputs", key, proof, "--params", work / "params.json", "--r1cs", work / "r1cs.json"], work)
        if digest(work / "r1cs.json") != manifest["files"]["r1cs"]["sha256"]:
            raise ValueError("inner circuit mismatch")
        if parameters(decode((work / "params.json").read_bytes())) != manifest["protocol_parameters"]:
            raise ValueError("protocol mismatch")
        environment = dict(os.environ, OXIDE_WRAPPER_OUTPUT=str(work / "response.json"))
        for flag in ["OXIDE_WRAPPER_CHECK_ONLY", "OXIDE_WRAPPER_COMPILE_ONLY", "OXIDE_WRAPPER_CCS"]:
            environment.pop(flag, None)
        if "ccs" in manifest["files"]:
            environment["OXIDE_WRAPPER_CCS"] = str(checked_file(manifest, "ccs"))
        wrapper = checked_file(manifest, "wrapper_binary") if "wrapper_binary" in manifest["files"] else WRAPPER
        run([wrapper, "--config", work / "params.json", "--r1cs", work / "r1cs.json", "--pk", checked_file(manifest, "wrapper_pk"), "--vk", checked_file(manifest, "wrapper_vk")], work, environment)
        response = (work / "response.json").read_bytes()
        verify_response(manifest, request, response)
    return response, time.monotonic() - start


def pin(args):
    config = decode(pathlib.Path(args.config).read_bytes())
    if not {"blinded_commitment_whir_config", "blinding_commitment_whir_config", "protocol_id"} <= config.keys():
        raise ValueError("hiding protocol parameters required")
    files = {}
    for name in ["inner_vk", "r1cs", "wrapper_pk", "wrapper_vk", "inner_binary", "wrapper_binary", "ccs"]:
        if getattr(args, name) is None:
            continue
        path = pathlib.Path(getattr(args, name)).resolve()
        files[name] = {"path": str(path), "sha256": digest(path), "bytes": path.stat().st_size}
    circuit_id = statement_identity(parameters(config), len(config["public_inputs"]), files)
    manifest = {"schema": "oxide.provekit-wrapper.v1", "identity": "public-statement-v2", "development_setup": True, "statement": args.statement, "circuit_id": circuit_id, "files": files, "protocol_parameters": parameters(config), "public_input_count": len(config["public_inputs"])}
    pathlib.Path(args.output).write_text(json.dumps(manifest, indent=2) + "\n")
    print(circuit_id)


def serve(manifest, port, max_successful_jobs=0):
    busy = threading.Lock()
    completed = 0

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            nonlocal completed
            started = time.monotonic()
            status, response, size = 400, b'{"error":"invalid request"}', 0
            if self.path != "/wrap":
                self.send_error(404)
                return
            if not busy.acquire(blocking=False):
                self.send_error(503, "wrapper busy")
                return
            try:
                self.connection.settimeout(30)
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= MAX_REQUEST or self.headers.get("Transfer-Encoding"):
                    raise ValueError("invalid size")
                data = self.rfile.read(size)
                if len(data) != size:
                    raise ValueError("incomplete request")
                response, _ = wrap(manifest, decode(data))
                status = 200
            except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired):
                pass
            finally:
                busy.release()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)
            print(json.dumps({"status": status, "request_bytes": size, "response_bytes": len(response), "elapsed_ms": (time.monotonic() - started) * 1000}), flush=True)
            if status == 200:
                completed += 1
                if max_successful_jobs and completed >= max_successful_jobs:
                    self.server.shutdown()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(json.dumps({"listen": f"http://127.0.0.1:{server.server_port}/wrap", "circuit_id": manifest["circuit_id"]}), flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("pin")
    setup.add_argument("--inner-binary", default=str(INNER))
    setup.add_argument("--wrapper-binary", default=str(WRAPPER))
    setup.add_argument("--ccs")
    for flag in ["inner-vk", "r1cs", "wrapper-pk", "wrapper-vk", "config", "statement", "output"]:
        setup.add_argument("--" + flag, required=True)
    for action in ["request", "wrap", "verify", "submit", "serve"]:
        command = commands.add_parser(action)
        command.add_argument("--manifest", required=True)
        if action == "request":
            command.add_argument("--proof", required=True)
        elif action != "serve":
            command.add_argument("--request", required=True)
        if action in ["request", "wrap", "submit"]:
            command.add_argument("--output", required=True)
        if action == "verify":
            command.add_argument("--response", required=True)
        if action == "submit":
            command.add_argument("--url", default="http://127.0.0.1:8766/wrap")
        if action == "serve":
            command.add_argument("--port", type=int, default=8766)
            command.add_argument("--max-successful-jobs", type=int, default=0)
    args = parser.parse_args()
    if args.command == "pin":
        return pin(args)
    manifest = load_manifest(args.manifest, args.command in ["serve", "wrap"])
    if args.command == "serve":
        if args.max_successful_jobs < 0:
            raise ValueError("invalid job limit")
        return serve(manifest, args.port, args.max_successful_jobs)
    if args.command == "request":
        proof = decode(pathlib.Path(args.proof).read_bytes())
        request = {"circuit_id": manifest["circuit_id"], "public_claim": [str(int.from_bytes(bytes.fromhex(v), "little")) for v in proof["public_inputs"]], "proof": proof}
        validate_request(request, manifest)
        pathlib.Path(args.output).write_text(json.dumps(request))
        return
    data = pathlib.Path(args.request).read_bytes()
    request = decode(data)
    validate_request(request, manifest)
    if args.command == "wrap":
        response, _ = wrap(manifest, request)
    elif args.command == "submit":
        operation = urllib.request.Request(args.url, data=data, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(operation, timeout=OPERATION_TIMEOUT + 120) as result:
            response = result.read(MAX_REQUEST + 1)
    else:
        response = pathlib.Path(args.response).read_bytes()
    if len(response) > MAX_REQUEST:
        raise ValueError("response too large")
    verify_response(manifest, request, response)
    if args.command != "verify":
        pathlib.Path(args.output).write_bytes(response)


if __name__ == "__main__":
    main()
