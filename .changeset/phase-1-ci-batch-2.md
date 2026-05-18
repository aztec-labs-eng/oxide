---
"@oxide/infra": minor
---

Phase 1 Batch 2 (PR validation, devops.md §1.4–1.6): .github/workflows/ci-forge.yml (forge test correctness gate + forge coverage with 80% gate on src/oxide/**, two gas-asserting tests in TEEPortal.registerTee.t.sol skip their gas bounds under FORGE_COVERAGE=1), .github/workflows/ci-noir.yml (aztec-nargo check + test per noir project, path-filtered to noir-projects/**), .github/workflows/ci-e2e.yml (boots anvil + Aztec node for @oxide/end-to-end, ubuntu-latest with continue-on-error pending larger runner — devops.md §1.5 IMPROVE).
