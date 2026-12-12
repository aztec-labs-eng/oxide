#!/usr/bin/env python3
"""Fetch Noir release tags and reject moved tags or modified dependency sources."""

import hashlib
import json
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parent
pins = json.loads((root / "library-dependencies.json").read_text())
for repository, pin in pins.items():
    path = pathlib.Path.home() / "nargo/github.com" / repository / pin["tag"]
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "clone", "--depth", "1", "--branch", pin["tag"], "https://github.com/" + repository, str(path)], check=True)
    actual = subprocess.check_output(["git", "-C", str(path), "rev-parse", "HEAD"], text=True).strip()
    if actual != pin["commit"] or hashlib.sha256((path / "Nargo.toml").read_bytes()).hexdigest() != pin["manifest_sha256"]:
        raise SystemExit(f"Dependency changed: {repository}")
    subprocess.run(["git", "-C", str(path), "diff", "--quiet", "HEAD", "--"], check=True)
    print(f"Verified {repository}: {actual}")
