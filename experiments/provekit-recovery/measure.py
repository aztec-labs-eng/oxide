#!/usr/bin/env python3
"""Record one diagnostic command. Never treat process RSS as browser acceptance."""

import datetime
import hashlib
import json
import os
import pathlib
import platform
import resource
import subprocess
import sys
import time

root = pathlib.Path(__file__).resolve().parent
repo_root = root.parents[1].resolve()
name, *command = sys.argv[1:]
if not name.replace("-", "").replace("_", "").isalnum() or not command:
    raise SystemExit("Usage: measure.py NAME COMMAND [ARG...]")
results = root / "results"
results.mkdir(exist_ok=True)


def portable_path(value):
    path = pathlib.Path(value)
    if path.is_absolute():
        try:
            return path.resolve().relative_to(repo_root).as_posix()
        except ValueError:
            return f"<external>/{path.name}"
    return value


start = time.monotonic()
with (results / f"{name}.log").open("w") as log:
    process = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT)
usage = resource.getrusage(resource.RUSAGE_CHILDREN)
record = {
    "schema": "oxide.provekit-command.v1",
    "timestamp_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "command": [portable_path(value) for value in command],
    "cwd": portable_path(str(pathlib.Path.cwd().resolve())),
    "runtime_configuration": {key: os.environ[key] for key in ["GOMEMLIMIT", "GOGC", "GOMAXPROCS", "OXIDE_WRAPPER_CCS", "OXIDE_WRAPPER_COMPILE_ONLY", "OXIDE_WRAPPER_CHECK_ONLY"] if key in os.environ},
    "platform": platform.platform(),
    "elapsed_ms": (time.monotonic() - start) * 1000,
    "exit_code": process.returncode,
    "child_user_cpu_seconds": usage.ru_utime,
    "child_system_cpu_seconds": usage.ru_stime,
    "child_maxrss_os_value": usage.ru_maxrss,
    "maxrss_unit": "bytes" if sys.platform == "darwin" else "KiB",
    "memory_scope": "OS child process high-water mark; not total page or worker attributable RAM",
    "log_sha256": hashlib.sha256((results / f"{name}.log").read_bytes()).hexdigest(),
}
(results / f"{name}.json").write_text(json.dumps(record, indent=2) + "\n")
print(json.dumps(record, indent=2))
raise SystemExit(process.returncode)
