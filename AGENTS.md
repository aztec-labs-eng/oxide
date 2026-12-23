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
Write `trust_model.md` at a high level. State behavior and guarantees. Do not name functions, addresses, or call sequences unless the concept needs them.

## Linear issues

Before you start work on a change, search Linear for an open issue that matches the work. If no issue matches, create one before you start the work. Use the `linear-issues` skill for the team, the project, and the labels.

## Development commands

Use the narrowest command that covers the changed layer. Run full `./bootstrap.sh` only when cross-layer generated outputs are required.

- All dependencies: `./bootstrap.sh deps`.
- L1 dependencies: `./l1-contracts/bootstrap.sh deps`.
- L1 generated verifiers: `./l1-contracts/bootstrap.sh generate`.
- L1 build or test: `./l1-contracts/bootstrap.sh build` or `./l1-contracts/bootstrap.sh test`.
- L1 lint: `./l1-contracts/bootstrap.sh lint`.
- Noir build: `./noir-projects/bootstrap.sh <package>...`.
- Noir pins: `./bootstrap.sh` re-pins the packages that `noir-projects/pin.sh` lists. Commit `noir-projects/pinned-noir-artifacts.tar.gz` and `.json` with the change. A PR that moves a class id or a refund circuit's vk needs the `noir-pin-breaking` label. See `noir-projects/README.md`.
- TypeScript build or test: `(cd yarn-project && yarn workspace <package-name> run build)`; replace `build` with `test`.
- TypeScript lint: `./bootstrap.sh lint <package-dir>...`; omit package directories for full lint.
- TypeScript e2e: `(cd yarn-project && yarn workspace @oxide/end-to-end run test:e2e <suite>)`, where `<suite>` is a test path pattern such as `e2e_oxide_portal/withdraw_flows`. Each suite starts its own anvil and Aztec node.

Do not symlink dependencies, submodules, generated files, or build outputs between worktrees.

## Aztec toolchain

Build, test, and deploy scripts use the aztec-up release pinned in `aztec-toolchain.sh` and call only its prefixed binaries (`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-txe`, `aztec-forge`, `aztec-cast`, `aztec-anvil`). Install with `aztec-up install <version> && aztec-up use <version>`.

The deployer (`deployer/`) is the exception for `cast` and `anvil`: it calls the unprefixed binaries of the Foundry release that every deploy workflow installs with `foundry-rs/foundry-toolchain`. `deployer/src/test/test_workflow_pins.ts` makes sure that all workflows pin the same release. Do not mix the two toolchains in the deployer.

## Aztec e2e fixtures

aztec-node does not publish `@aztec-labs/end-to-end` anymore. The e2e harness uses a copy of its `setup()`, its options and its test wallet in `yarn-project/end-to-end/src/aztec_e2e/`. The copy comes from the aztec-node tag of the pinned `@aztec-labs/*` version.

- Do not edit the copy. When you change the `@aztec-labs/*` version, run `node scripts/sync_aztec_e2e.mjs <tag>` in `yarn-project/end-to-end`, then `./bootstrap.sh format end-to-end`. The README of the copy names its tag.
- If the copy imports a module that it does not include, the script stops. Add the module to `FILES` in the script.
- If the copy imports a package, add the package to the dependencies of `@oxide/end-to-end`.

## GitHub workflows

All new GitHub workflows must use only pinned GitHub Actions: `uses: owner/repo@<full commit SHA> # vX.Y.Z`.

## Solidity comments

Do not write comments in Solidity files. `./l1-contracts/bootstrap.sh lint` fails on a comment that is not in the license header before `pragma` and that no tool reads. Only humans can write code comments on solidity files, agents shouldn't.

## Forge environment variables

Calling the `setEnv` cheatcode is banned. Forge runs tests in parallel and they share one process environment, so a write in one test changes what another test reads at the same time.

Outside tests, read the environment only through `OxideScript`, so tests can fake it with `test/helpers/FakeEnv.sol`. Tests can read the environment directly, because only `setEnv` writes it. `./l1-contracts/bootstrap.sh lint` enforces these rules.

## Bindings-free client modules

Some `@oxide/oxide-client` modules do not use the generated bindings (`@oxide/noir-contracts.js`), so external clients, for example the zk.money wallet, can import them without building the bindings.

- Do not import the bindings, or a module that does, into a bindings-free module. Type each contract handle structurally, as a slice of the bindings with only the methods the module calls.
- Do not delete a bindings-free module or merge it into one that needs the bindings. Update it alongside any contract rename or move that changes a call.

## Enclave code in oxide-lib-tee

`@oxide/oxide-lib-tee` holds only the code that the enclave imports. The enclave image includes it, so each change to it changes the enclave PCR0.

- Add a module to `oxide-lib-tee` only if `@oxide/tee-enclave` imports it. Put all other shared code in `@oxide/oxide-lib`.
- Only `tee-enclave` imports `oxide-lib-tee`. Lint enforces this rule.
- `oxide-lib` compiles its own copy of the `oxide-lib-tee` sources in `oxide-lib/src/tee/`, against the `@aztec-labs/*` versions of `oxide-lib`. Thus `oxide-lib-tee` and `tee-enclave` can stay on older Aztec versions, and an Aztec bump in the other packages does not change the enclave PCR0.
- `oxide-lib/scripts/copy_tee_sources.mjs` writes the copy. The `oxide-lib` build and lint, and the Jest configs that load `oxide-lib` sources, run it. The copy is gitignored and read-only. Edit the code in `oxide-lib-tee/src`, never in the copy.
- For each `oxide-lib-tee` module, `oxide-lib` has a module at the same path that re-exports the copy. When you add a module to `oxide-lib-tee`, add this module to `oxide-lib`. When you add a dependency to `oxide-lib-tee`, add it to `oxide-lib` too.
- Keep tests and test helpers in `oxide-lib`, not in `oxide-lib-tee`. These tests run the copy. For each value that the enclave computes with Aztec code (a hash, a root, a siloed tag, a wire encoding), keep a test that compares the result to a fixed value from the enclave build. This test finds a difference between the Aztec versions of the enclave and of `oxide-lib`.

## Aztec versions

The enclave uses the `@aztec-labs/*` versions that the `package.json` files of `oxide-lib-tee` and `tee-enclave` declare. The other workspaces can use a newer version.

- To bump Aztec without a new PCR0, change all workspaces except `oxide-lib-tee` and `tee-enclave`. The image includes their `package.json` files, so do not change them. The `resolutions` in `yarn-project/package.json` apply only to the dependencies of `@aztec-labs/end-to-end`, so that they do not move the enclave. The PCR0 gate must pass without the `enclave-pcr0-breaking` label.
- Code of the two versions meets only through the wire: the sealed JSON requests and replies. The e2e harness (`LocalEnclave`) sends them to an in-process `EnclaveSession`. The `tee-enclave` tests get the `oxide-lib` fixtures through `tee-enclave/src/testing/client_fixtures.ts`, which rebuilds their results as classes of the enclave's version.

## Note size

The L2 token contract must enforce a maximum note size at or below every withdrawal and refund limit (per-tx, daily, or global), because a frozen portal refunds only whole notes.

## Documentation style

Use ASD-STE100 (Simplified Technical English).
This applies to both markdown docs and code docs.

## Markdown style

Markdown is NOT hard-wrapped at 80 chars — paragraphs are single long lines and the editor handles soft-wrap.

## Validation

### During implementation

Run focused builds and tests for changed behavior.
If a pull, rebase, or new worktree changed `yarn-project/`, `noir-projects/`, or `l1-contracts/`, run `./bootstrap.sh` before you trust `tsc` or lint results.

### Before pushing code changes

Run `./bootstrap.sh format --check`.
For TypeScript changes, run `./bootstrap.sh lint <package-dir>...` for every changed package.
For Solidity changes, run `./l1-contracts/bootstrap.sh lint`.

### Before final handoff

Run full `./bootstrap.sh lint` when TypeScript changes cross workspace boundaries, shared exports, configuration, or generated outputs.

## Pull requests: open as drafts

`gh pr create` MUST include `--draft`. Only mark a PR ready for review when the user explicitly asks to.

Ask the user before you apply the `ci-draft` label to a draft PR, because the label starts CI on the draft. Apply it with `gh pr edit --add-label ci-draft` only after the user explicitly agrees.
