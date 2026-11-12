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

For local deployment setup or customization, read [.agents/skills/oxide-local-deployment/SKILL.md](.agents/skills/oxide-local-deployment/SKILL.md).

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
- TypeScript e2e: `(cd yarn-project && yarn workspace @oxide/end-to-end run test:e2e <suite>)`, where `<suite>` is a test path pattern such as `account`. Each suite starts its own anvil and Aztec node.

Do not symlink dependencies, submodules, generated files, or build outputs between worktrees.

## Aztec toolchain

Build, test, and deploy scripts use the aztec-up release pinned in `aztec-toolchain.sh` and call only its prefixed binaries (`aztec`, `aztec-nargo`, `aztec-bb`, `aztec-txe`, `aztec-forge`, `aztec-cast`, `aztec-anvil`). Install with `aztec-up install <version> && aztec-up use <version>`.

The deployer (`deployer/`) is the exception for `cast` and `anvil`: it calls the unprefixed binaries of the Foundry release that every deploy workflow installs with `foundry-rs/foundry-toolchain`. `deployer/src/test/test_workflow_pins.ts` makes sure that all workflows pin the same release. Do not mix the two toolchains in the deployer.

## GitHub workflows

All new GitHub workflows must use only pinned GitHub Actions: `uses: owner/repo@<full commit SHA> # vX.Y.Z`.

## Solidity comments

Do not write comments in Solidity files. `./l1-contracts/bootstrap.sh lint` fails on a comment that is not in the license header before `pragma` and that no tool reads. Only humans can write code comments on solidity files, agents shouldn't.

## Forge environment variables

Calling the `setEnv` cheatcode is banned. Forge runs tests in parallel and they share one process environment, so a write in one test changes what another test reads at the same time.

Outside tests, read the environment only through `OxideScript`, so tests can fake it with `test/helpers/FakeEnv.sol`. Tests can read the environment directly, because only `setEnv` writes it. `./l1-contracts/bootstrap.sh lint` enforces these rules.

## Subsidy checks

Every relayer subsidy must pass the subsidy check ([l1-contracts/subsidy-check/README.md](./l1-contracts/subsidy-check/README.md)). When you add a subsidy contract, or change how a subsidy prices or pays:

- A contract that reads the gas price, inherits a contract that does, or calls a library that does, is a subsidy, whatever its name. A contract that only calls a subsidy contract, such as a withdrawal executor that calls its withdrawal subsidy, is not a subsidy.
- A new flow or execution variant is one row in `l1-contracts/subsidy-check/gas.json` with its bounds, plus the seed row that routes it. Then run `python3 -I l1-contracts/subsidy-check/gen.py`: it writes the flow's corner tests and the row's fork pin. A flow that is not live at its target is a known gap in `flows.GAP_FLOWS`, with its Linear issue. Do not write relay-pricing or ceiling-calibration tests by hand: the gas rows are those tests.
- A new quote shape needs its property tests in `l1-contracts/test/subsidy-check/subsidies/`: no farming, liveness with a 1 token-wei margin, lower prices, the boundaries, the exact quote for all the values that the code accepts, and a token that does not have 18 decimals, each with a positive witness. A fuzz test makes its inputs inside its premise with `bound()`, and does not call `vm.assume` or return early.
- A new subsidy needs the farm-safety property: a test contract that inherits `SubsidyFarmSafety` in `l1-contracts/test/subsidy-check/subsidies/` and implements its hooks ([Farm safety](./l1-contracts/subsidy-check/README.md#farm-safety)). A caller shape that only this subsidy has is a value of its hooks, not a separate test.
- Write or update the subsidy's entry in `l1-contracts/subsidy-check/registry.py`: the tests that it needs and each known gap with its Linear issue. A subsidy that the check cannot test gets an exemption with the reason and the hash of its source, for a human to accept. Do not update the hash of an exemption without a human review.
- Put each subsidy test in `l1-contracts/test/subsidy-check/`, in a file whose name contains `Subsidy` and a test contract whose name starts with the subsidy's name, and name it in the subsidy's registry entry. The check fails on a subsidy test outside that folder and on a test in it that the registry does not name.
- Run `./l1-contracts/subsidy-check/check.sh`. It must pass.

## Bindings-free client modules

Some `@oxide/oxide-client` modules do not use the generated bindings (`@oxide/noir-contracts.js`), so external clients, for example the zk.money wallet, can import them without building the bindings.

- Do not import the bindings, or a module that does, into a bindings-free module. Type each contract handle structurally, as a slice of the bindings with only the methods the module calls.
- Do not delete a bindings-free module or merge it into one that needs the bindings. Update it alongside any contract rename or move that changes a call.

## Enclave code in oxide-lib-tee

`@oxide/oxide-lib-tee` holds only the code that the enclave imports. The enclave image includes it, so each change to it changes the enclave PCR0.

- Add a module to `oxide-lib-tee` only if `@oxide/tee-enclave` imports it. Put all other shared code in `@oxide/oxide-lib`.
- Keep tests and test helpers in `oxide-lib`, not in `oxide-lib-tee`.
- `oxide-lib` re-exports each `oxide-lib-tee` module at the same path. When you add a module to `oxide-lib-tee`, add its re-export to `oxide-lib`.

## Note size

The L2 token contract must enforce a maximum note size at or below every withdrawal and refund limit (per-tx, daily, or global), because a frozen portal refunds only whole notes.

## Experiments

An experiment is a feature that can be removed by deleting its folders. Its Solidity lives in `l1-contracts/src/periphery/experiments/<name>/` with tests in `l1-contracts/test/periphery/experiments/<name>/`, its TypeScript lives in `yarn-project/experiments/src/<name>/`, one folder per experiment in the `@oxide/experiments` package, and its Etherplan project lives in `etherplan/features/<name>/`.

- An experiment touches shared code only through one-line hooks: ABI generator targets and the package index line.
- An experiment must not change core contracts, the enclave, the Noir circuits, or the generic deploy pipeline.
- It deploys its own contracts as a feature unit (`deployer/docs/deployment-model.md#features`), which binds the bridges it serves. The pipeline deploys and composes everything else as it does for any other deployment.
- A change that an experiment needs in shared code must be general and correct on its own for the existing system. If it only makes sense for the experiment, it belongs in the experiment.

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
