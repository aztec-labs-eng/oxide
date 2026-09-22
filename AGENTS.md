# Oxide

## Design documentation

The index for design documentation is [engineering-design-docs/README.md](./engineering-design-docs/README.md).
For design tasks, use the index to select the applicable document, then read only the applicable sections.
For implementation tasks, read the code, not the design documents, unless the plan or task cites a document.
The code is authoritative. When a design document conflicts with the code, follow the code and report the mismatch.
After a context compaction, use your compaction summary first. If you need a detail again, re-read only the applicable section, not the whole document.
When you add, remove, or rename a design document, update the index in the same change.
When you change the headings of a document that has a table of contents, update its table of contents in the same change.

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
- L1 lint: `./l1-contracts/bootstrap.sh lint`.
- Noir build: `./noir-projects/bootstrap.sh <package>...`.
- TypeScript build or test: `(cd yarn-project && yarn workspace <package-name> run build)`; replace `build` with `test`.
- TypeScript lint: `./bootstrap.sh lint <package-dir>...`; omit package directories for full lint.

Do not symlink dependencies, submodules, generated files, or build outputs between worktrees.

## Aztec toolchain

Build, test, and deploy scripts use the aztec-up release pinned in `aztec-toolchain.sh` and call only its prefixed binaries (`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-txe`, `aztec-forge`, `aztec-cast`, `aztec-anvil`). Install with `aztec-up install <version> && aztec-up use <version>`.

## Solidity comments

Do not write comments in Solidity files. `./l1-contracts/bootstrap.sh lint` fails on a comment that is not in the license header before `pragma` and that no tool reads. Only humans can write code comments on solidity files, agents shouldn't.

## Bindings-free client modules

These `@oxide/oxide-client` modules do not use the generated bindings (`@oxide/noir-contracts.js`): `broadcaster_calls.ts`, `sipa_event_calls.ts` and `swap_on_withdraw.ts`. External clients, for example the zk.money wallet, build them with their own bindings and do not build `@oxide/noir-contracts.js`. These clients import the modules through the `@oxide/oxide-client/<module>.js` subpaths.

- Do not import the generated bindings into a bindings-free module. Do not import a module that imports them, for example `broadcaster.ts`, `sipa_events.ts` or `index.ts`. Type each contract handle structurally, as a slice of the bindings that has only the methods that the module calls.
- Do not delete a bindings-free module. Do not merge it into a module that needs the bindings. When a contract rename or move changes a call, update the bindings-free module in the same change.
- `broadcaster.ts` and `sipa_events.ts` do a compile-time check that the generated bindings satisfy the structural types.
- The `no-restricted-imports` rule in `yarn-project/oxide-client/eslint.config.js` enforces the import ban. When you add a bindings-free module, add it to that rule.

## Documentation style

Use ASD-STE100 (Simplified Technical English).
This applies to both markdown docs and code docs.

## Markdown style

Markdown is NOT hard-wrapped at 80 chars — paragraphs are single long lines and the editor handles soft-wrap.

## Validation

### During implementation

Run focused builds and tests for changed behavior.
Run `./bootstrap.sh` first only when lint needs missing or stale generated artifacts or build outputs.

### Before pushing code changes

Run `./bootstrap.sh format --check`.
For TypeScript changes, run `./bootstrap.sh lint <package-dir>...` for every changed package.
For Solidity changes, run `./l1-contracts/bootstrap.sh lint`.

### Before final handoff

Run full `./bootstrap.sh lint` when TypeScript changes cross workspace boundaries, shared exports, configuration, or generated outputs.

## Pull requests: open as drafts

`gh pr create` MUST include `--draft`. Only mark a PR ready for review when the user explicitly asks to.
