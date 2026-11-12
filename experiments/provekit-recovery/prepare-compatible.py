#!/usr/bin/env python3
"""Reproduce the pinned Noir frontend backport without changing upstream trees."""

import hashlib
import json
import pathlib
import shutil
import subprocess

root = pathlib.Path(__file__).resolve().parent
patches = root / "patches"
pin = json.loads((patches / "recursive-noir26.json").read_text())
for name, expected in pin["hashes"].items():
    if hashlib.sha256((patches / name).read_bytes()).hexdigest() != expected:
        raise SystemExit(f"Changed compatibility patch: {name}")
destination = root / "artifacts/recursive-noir26-src"
if (destination / "Cargo.toml").exists():
    reverse = ["git", "apply", "--reverse", "--check", str(patches / "recursive-noir26.patch")]
    if subprocess.run(reverse, cwd=destination, capture_output=True).returncode:
        raise SystemExit("Generated compatibility source has unexpected edits; preserve it before rebuilding")
    subprocess.run(["git", "apply", "--reverse", str(patches / "recursive-noir26.patch")], cwd=destination, check=True)
shutil.copytree(root / "upstream-recursive", destination, ignore=shutil.ignore_patterns("target", ".git"), dirs_exist_ok=True)
subprocess.run(["git", "apply", "--check", str(patches / "recursive-noir26.patch")], cwd=destination, check=True)
subprocess.run(["git", "apply", str(patches / "recursive-noir26.patch")], cwd=destination, check=True)
shutil.copyfile(patches / "recursive-noir26.Cargo.lock", destination / "Cargo.lock")
print(destination)
