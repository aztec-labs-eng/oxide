# Changesets

This directory hosts the routine-artifact release queue described in [devops.md §3.5](../devops.md). The Changesets CLI (`yarn changeset`) is installed in Phase 2.11; until then this directory exists only so the `.claude/hooks/check_changesets.sh` Stop hook knows we're past the "initial setup" boundary (a lone `README.md` here means "no real changesets yet, don't block").

## Adding a changeset by hand (before Phase 2.11)

Until the CLI is installed, hand-author files of the form:

```markdown
---
"@oxide/<package>": minor
---

One-line summary of the change.
```

valid package keys (mirrored in `.claude/hooks/routine_artifacts.tsv`):

- `@oxide/oxide-client`
- `@oxide/tee-attestation`
- `@oxide/tee-proxy`
- `@oxide/scripts`
- `@oxide/infra`
- `@oxide/registration-ui`
- `@oxide/predicate-docs`

## Why this lives here

Changesets convention is `.changeset/<slug>.md` at repo root. The `Stop` hook and the Phase 1.10 CI gate both grep these files to figure out which routine artifacts have a pending bump entry. See §3.5.4 for the full hook contract.
