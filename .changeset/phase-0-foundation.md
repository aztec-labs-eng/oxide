---
"@oxide/infra": minor
---

Phase 0 foundation: terraform/bootstrap (S3 state backend, DynamoDB lock table, KMS key), terraform/modules/{oxide-account,github-oidc,env-registry}, terraform/envs/dev placeholder for OIDC + env registry, .github/workflows/{_meta/lint-workflows,gitleaks}, .gitleaks.toml, .claude/hooks/{check_changesets,suggest_changeset} + .claude/hooks/routine_artifacts.tsv, infra/README.md, hook into bootstrap.sh.
