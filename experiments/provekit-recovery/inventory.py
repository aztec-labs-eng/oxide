#!/usr/bin/env python3
"""Record source/artifact identities and verify that the prior spike is intact."""

import hashlib
import json
import pathlib
import subprocess

root = pathlib.Path(__file__).resolve().parent
repo = root.parent.parent


def entry(path):
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    return {"bytes": path.stat().st_size, "sha256": digest}


old = json.loads((root / "results/prior-work-hashes.json").read_text())
changed = [name for name, digest in old.items() if entry(repo / name)["sha256"] != digest]
sources = {}
for directory in [root, repo / "yarn-project/experiments/src/provekit-recovery"]:
    for path in directory.rglob("*"):
        if path.is_file() and not {"upstream", "upstream-v1", "upstream-mavros", "upstream-recursive", "artifacts", "cache", "node_modules", "results", "target", "__pycache__"} & set(path.relative_to(directory).parts):
            sources[str(path.relative_to(repo))] = entry(path)
artifacts = {str(path.relative_to(root)): entry(path) for path in (root / "artifacts").rglob("*") if path.is_file() and not {"mavros-build", "recursive-noir26-src"} & set(path.parts)}
for name in ["target/release-fast/provekit-cli", "target/wasm32-unknown-unknown/release-fast/provekit_wasm.wasm"]:
    path = root / "artifacts/recursive-noir26-src" / name
    if path.is_file():
        artifacts[str(path.relative_to(root))] = entry(path)
record = {
    "schema": "oxide.provekit-inventory.v1",
    "repository_head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip(),
    "sources": sources,
    "artifacts": artifacts,
    "prior_files_checked": len(old),
    "prior_files_changed": changed,
    "old_generated_artifacts": "Not regenerated; their existing inventory is preserved with the prior experiment.",
}
(root / "results/inventory.json").write_text(json.dumps(record, indent=2) + "\n")
print(json.dumps({"sources": len(sources), "artifacts": len(artifacts), "prior_files_checked": len(old), "prior_files_changed": changed}))
if changed:
    raise SystemExit("Prior experiment changed")
