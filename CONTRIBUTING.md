# Contributing Guidelines

These guidelines apply to the entire repository. [CODEOWNERS](./CODEOWNERS) lists the primary and secondary owner of each component.

## External contributions

We do not accept external pull requests at this time. We close unsolicited pull requests without review.

## The no-surprises rule

A code owner who reviews your PR must never be surprised by it. Every PR falls into one of three buckets:

- **Trivial**: typos, log levels, comments, renames, dependency pins, test-only fixes for an obvious flake. No issue required.
- **Obvious fix**: a bug whose fix is clear and local once you read the issue. Needs a Linear issue that describes the bug.
- **Everything else**: new features, refactors, changes to behavior, any [breaking change](#breaking-changes). Agree on the approach with a code owner **before** you write the code.

If you are unsure which bucket a change is in, it is not trivial.

## Before you open a PR

**Link a Linear issue.** Put `Fixes OX-1234` (or `Part of OX-1234`) in the PR description so Linear tracks it. Only trivial changes may skip this.

**Explain the motivation.** Put the _why_ where a reviewer can find it, in the Linear issue or in the PR description. The diff shows the _what_. Do not repeat it.

**Keep it small and focused.** Make one logical change per PR. Split refactors from behavior changes: land the pure refactor first, then the change on top of it. Use stacked PRs for large features. Reviewers send back a PR that mixes an unrelated cleanup with a fix.

**Test it.**

- A bug fix includes a test that fails without the fix and passes with it.
- New behavior comes with unit tests: forge tests for L1 contracts, Noir tests for circuits and for L2 contracts, and jest tests for TypeScript. If the change crosses component boundaries (L1 ↔ L2 messages, TEE, relayer, resolver), add or extend an e2e test.
- If a test is flaky, file an issue for it.

**Keep docs in sync.** Update [engineering-design-docs](./engineering-design-docs/) when you change a design, invariant, or flow. Update the [scorecard](./scorecards/) of a component when its CI/CD, security, observability, scalability, or resilience changes.

**Keep it observable.** Log routine events at `debug` or `verbose`, not `info`. Make each new failure mode emit a metric or a `warn` or `error` log that someone can alert on. Declare new metrics in the `@oxide/telemetry` registry.

**Own the diff.** You are accountable for every line, whoever or whatever wrote it. Read the diff before you request review. Remove debug logs, commented-out code, stray formatting changes, and anything unrelated to the PR.

## PR title and description

The PR title follows [Conventional Commits](https://www.conventionalcommits.org/) (`fix:`, `feat:`, `chore:`, `refactor:`, `docs:`, `test:`, `ci:`, optionally scoped like `fix(relayer):`). We squash-merge PRs, so the title becomes the commit message on `main`. Mark breaking changes with `!` (for example `refactor(deploy)!:`).

The description must include:

1. **A summary written by a human**: at least one sentence, at the top, that says what the PR does and, most importantly, why. Agent-generated detail can follow, but the opening line is yours.
2. **The linked Linear issue** (unless trivial).
3. **Breaking changes**, if any (see the next section).
4. **Where reviewers should focus**, if the PR is large or has a subtle part, or if anything was contentious during design or development.

## Breaking changes

Oxide's L1 contracts are not upgradeable. A change to deployed code ships as a new contract generation, and older versions stay live while users still hold funds in them. A change is breaking when it needs a new generation, or when it stops a live version, an external client, or an operator from working as before.

Call these out in the description. Say what breaks, which live versions it affects, and what the migration path is:

- **User funds and recovery**: how addresses, notes, and commitments are derived (SIPA addresses, recipient and recovery commitments, account addresses), note formats, and the refund and withdraw-after-freeze paths. A change here can strand funds that users already hold. Say how existing users keep access to them.
- **L1 contracts**: bytecode, ABIs, events, and errors. Any bytecode change needs a new contract generation. Services and clients decode these events and errors.
- **Circuits**: the refund circuits and the resolver circuit. A circuit change changes its verification key and its generated L1 verifier, so it needs a new contract generation.
- **L2 contracts**: the token and broadcaster contracts. A contract change changes its class ID, so it needs a new deployment. An Aztec toolchain bump can change class IDs too.
- **TEE enclave**: the enclave image. A new image has a new PCR0, and `TeeRegistry` fixes the approved PCR0 at deployment, so a new image needs a new contract generation.
- **Shared constants**: `OxideConstants.gen.sol` and the constants that L1, L2, circuits, and TypeScript share. All sides must change together.
- **Deployment**: the desired-state files in `deployments/`, the deployment-env manifest schema that the app and the relayer read, and Terraform state. Say whether a rollout needs a manual step.
- **Service interfaces**: the HTTP APIs of the relayer, resolver gateway, TEE, and account service, and their environment variables and config defaults.
- **Client SDK**: exports of `@oxide/oxide-client`, `@oxide/oxide-lib`, and `@oxide/enclave-lib` that external clients import, including the bindings-free modules.
- **Observability**: renamed or removed metrics and log fields that dashboards or alerts depend on.

## Review

- We assume that a PR that is not a draft is ready to merge, unless its description says otherwise. If you do not intend to merge a PR yet, mark it as a draft.
- GitHub requests code owners automatically. Get an approval from an owner of each component that the PR changes.
- Push new commits in response to review instead of force-pushing, so reviewers can see what changed since their last pass. Re-request review when you are done.
- Anyone can merge an approved PR. The author is responsible for seeing it through until it merges: keep CI green, resolve conflicts, and chase reviews.
