---
"@oxide/infra": minor
---

Phase 1 Batch 1 (PR validation, devops.md §1.1–1.3): .github/workflows/ci-format.yml (forge/prettier/nargo/terraform per-toolchain jobs, foundry pinned v1.7.1, aztec toolchain pinned 4.3.0-nightly.20260513 matching repo deps), .github/workflows/ci-lint.yml (single job: full ./bootstrap.sh + sequential eslint loop — replaces N×yarn-install matrix), .github/workflows/ci-jest.yml (single job: yarn install + sequential test loop), yarn-project/.prettierignore (quarantine generated paths), forge fmt + prettier --write baseline (no protocol impact).
