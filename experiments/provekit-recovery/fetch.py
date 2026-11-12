#!/usr/bin/env python3
"""Fetch exact public source revisions and check their dependency manifests."""

import hashlib
import json
import pathlib
import subprocess
import tempfile
import urllib.request

root = pathlib.Path(__file__).resolve().parent
pins = json.loads((root / "dependencies.json").read_text())
for folder, pin in pins.items():
    destination = root / folder
    if not destination.exists():
        with tempfile.TemporaryDirectory(dir=root) as temporary:
            archive = pathlib.Path(temporary) / "source.tar.gz"
            repository = pin["repository"].removeprefix("https://github.com/")
            url = f"https://api.github.com/repos/{repository}/tarball/{pin['commit']}"
            with urllib.request.urlopen(url) as response:
                archive.write_bytes(response.read())
            destination.mkdir()
            subprocess.run(["tar", "-xzf", str(archive), "--strip-components=1", "-C", str(destination)], check=True)
    for name, expected in pin["files"].items():
        if hashlib.sha256((destination / name).read_bytes()).hexdigest() != expected:
            raise SystemExit(f"Pinned dependency mismatch: {folder}/{name}")
    print(f"Verified {folder}: {pin['commit']}")
