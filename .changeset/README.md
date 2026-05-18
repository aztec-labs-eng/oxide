# Changesets

This directory hosts the routine-artifact release queue. The Changesets CLI (`yarn changeset`) is not installed yet; until then, hand-author files of the form:

```markdown
---
"@oxide/<package>": minor
---

One-line summary of the change.
```

Valid package keys (mirrored in `.claude/hooks/routine_artifacts.tsv`):

- `@oxide/oxide-client`
- `@oxide/tee-attestation`
- `@oxide/tee-proxy`
- `@oxide/scripts`
- `@oxide/infra`
- `@oxide/registration-ui`
- `@oxide/predicate-docs`

The `Stop` hook (`.claude/hooks/check_changesets.sh`) grep these files to figure out which routine artifacts have a pending bump entry. A lone `README.md` here means "no real changesets yet, don't block".
