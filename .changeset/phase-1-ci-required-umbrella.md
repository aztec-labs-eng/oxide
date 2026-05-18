---
"@oxide/infra": minor
---

Phase 1 Batch 3 (devops.md §1.11): .github/workflows/ci-required.yml — single umbrella check that polls every PR-validation check on the SHA and goes green only when each required one does (path-filtered checks like `ci-noir` and `_meta/lint-workflows` are non-blocking when absent). Excludes `ci-e2e` (informational until larger runners). infra/README.md documents the workflow matrix, version-pin coupling (foundry v1.4.1 ↔ AZTEC_VERSION 4.3.0-nightly.20260513), and the exact branch-protection-on-main setup.
