# Oxide

Design documentation lives in [engineering-design-docs/](./engineering-design-docs)

## Agent guidance

Treat `AGENTS.md` as the canonical guidance file. Update it instead of `CLAUDE.md`.

## Workflow rule

Keep the documentation in engineering-design-docs in sync with code.
This applies only to conceptual changes - don't modify the docs because of implementation details.

## Development commands

Use the narrowest command that covers the changed layer. Run full `./bootstrap.sh` only when cross-layer generated outputs are required.

- All dependencies: `./bootstrap.sh deps`.
- L1 dependencies: `./l1-contracts/bootstrap.sh deps`.
- L1 generated verifiers: `./l1-contracts/bootstrap.sh generate`.
- L1 build or test: `./l1-contracts/bootstrap.sh build` or `./l1-contracts/bootstrap.sh test`.
- Noir build: `./noir-projects/bootstrap.sh <package>...`.
- TypeScript build or test: `(cd yarn-project && yarn workspace <package-name> run build)`; replace `build` with `test`.

Do not symlink dependencies, submodules, generated files, or build outputs between worktrees.

## Documentation style

Use ASD-STE100 (Simplified Technical English).
This applies to both markdown docs and code docs.

### Style

- **Line width**: wrap comments and code at 120, not 80. Do not break early at ~80/100; a multi-line comment should look like prettier reflowed it, with only the last line short.
- **File names**: name a file after the primary class/type it contains (snake_case of the symbol — `RateLimiter` → `rate_limiter.ts`). When a file has no single dominant export, name it for its role instead.

## Markdown style

Markdown is NOT hard-wrapped at 80 chars — paragraphs are single long lines and the editor handles soft-wrap.

## Pre-push checks: run format + lint before every push

Run the checks listed in `.github/workflows/ci-format.yml` and `.github/workflows/ci-lint.yml`.
If some of those do not pass, do the fixes and commit.

## Pull requests: open as drafts

`gh pr create` MUST include `--draft`. Only mark a PR ready for review when the user explicitly asks to.
