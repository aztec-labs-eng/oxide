---
"@oxide/infra": minor
---

Initial DevOps foundation:

- Terraform scaffold: `bootstrap/` (S3 state backend, DynamoDB lock table, KMS key) and `modules/{oxide-account,github-oidc,env-registry}`, with a `dev` env wired up for OIDC + env registry.
- GitHub Actions: `ci-format` (forge/prettier/nargo/terraform), `ci-lint`, `ci-jest`, `ci-forge` (forge test + 80% coverage gate on `src/oxide/**`), `ci-noir`, `ci-e2e` (informational on `ubuntu-latest` for now), `gitleaks`, `_meta/lint-workflows` (actionlint + top-level-permissions check), and a `ci-required` umbrella that polls all required checks on the SHA. Foundry pinned to `v1.4.1` and `AZTEC_VERSION` pinned to `4.3.0-nightly.20260513` across every workflow.
- Stop hooks: `check_changesets.sh` (with `routine_artifacts.tsv` package allowlist) and `suggest_changeset.sh`, plus their `bats` test suite.
- Repo hygiene: `.gitleaks.toml`, `.gitignore` additions (Prover.toml, lcov.info), `yarn-project/.prettierignore` quarantining generated paths, and one-shot `forge fmt` + `prettier --write` baseline.
