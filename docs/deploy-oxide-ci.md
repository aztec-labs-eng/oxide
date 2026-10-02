# Deploy Oxide CI workflow

[`deploy-oxide.yml`](../.github/workflows/deploy-oxide.yml) runs the existing unit workflows as one GitHub Actions dependency graph. It derives concrete unit IDs from one numeric suffix, with optional overrides for units that need an existing ID. It does not allocate IDs or create bridge seeds; `deployments/seeds/<environment>/<bridge_id>.json` must exist at the selected source commit.

## Dispatch

Choose an environment, deployment type, and `unit_number`. For example, `001` derives `brg-001`, `chn-001`, `flt-001`, `rly-001`, `ns-001`, and `dep-001`. The six ID inputs are optional overrides, useful when a run reuses an existing unit. Only the IDs required by the selected deployment type are used. The preflight checks their grammar and rejects overrides supplied for units outside the selected type. The `dev` repository currently has bridge seeds for `brg-008` and `brg-010`; a run using `001` needs a `deployments/seeds/dev/brg-001.json` seed first, or a bridge ID override to an existing seed.

For a new dev run, `unit_number=010` selects the checked-in `brg-010` bridge seed and `ns-010` name-stack profile.

`publication` controls the end of the run:

| Value | Result |
| --- | --- |
| `plan` (default) | Deploy and verify every requested unit, then run the composition checks and upload the proposed entry. No entry pointer or public manifest is published. This is a live deployment, not a dry run. |
| `entry` | Recheck the entry plan and publish its current pointer. |
| `manifest` | Publish the entry, then publish its public `vN` manifest under the `OXIDE_RELEASE_LABEL` repository variable (defaults to `v1`). |

The workflow starts registrar and router image builds alongside core deployment. Core and channel contract jobs are ordered because they can use the same L1 deployer. Once the core and channel receipts exist, host release/PCR0/fleet work and name-stack plan/bootstrap/provision run on separate job branches. Relayer deploy waits for a **verified fleet receipt**. Name activation waits for both a provisioned name stack and a **verified relayer receipt**. The composition job waits for all receipts required by its deployment type; skipped branches are allowed only for types that omit them.

Only one `deploy-oxide` run per environment executes at a time. The independent jobs inside that run can overlap. Every first-rollout fleet job receives the same four selected references because the fleet has no `current.json` until `verify-publish` succeeds.

Every called workflow checks out the caller's `github.sha`. Publishing jobs expose their immutable `{path, sha256}` references as reusable workflow outputs. The coordinator passes those exact references to consumers and writes a public `deploy-oxide-report-<run_id>` artifact with the source SHA, references, and stage results. Each unit also retains its own evidence artifact. Relayer activation verifies that the deployed revision it reads is the one the coordinator passed. Name activation checks that smoke evidence names the provisioned revision returned by its branch. Composition publish compares the entry facts (including warnings) with the immediately preceding plan digest before it moves `current.json`; timestamps and source provenance are excluded from that comparison. An unchanged entry returns its existing reference.

## Operational gates

The selected GitHub environment must provide `AWS_DEPLOYMENT_ROLE_ARN`. The preflight checks that it is an IAM role ARN in the account declared for that environment in `infra/root/env.json`, before any deployment job starts. For `dev`, the role ARN has not been found in the rehearsal evidence; use `arn:aws:iam::537528034684:role/REPLACE_WITH_DEV_DEPLOY_ROLE_NAME` as the setup placeholder and replace it with the real OIDC deployment role before a live run. The workflows derive AWS region `eu-west-2` from `infra/root/env.json`; no GitHub `AWS_REGION` variable is needed. Set the repository variable `OXIDE_RELEASE_LABEL=v1` for manifest publication.

Configure two additional GitHub environments with required reviewers: `<environment>-pcr0-review` and `<environment>-entry-review`. Set `OXIDE_PCR0_REVIEW_GATE=enabled` and `OXIDE_ENTRY_REVIEW_GATE=enabled` respectively as environment variables, only after adding the reviewers. The first gate pauses after the host release artifact and before the add-only Portal PCR0 approval. The second pauses after the composition plan artifact and before entry publication. The jobs fail closed if their gate variable is missing. The reviewer should inspect the corresponding artifact and warnings before approving the environment job.

The `enclave-builder` self-hosted runner and the Ubuntu image build environment must be available. Fund the L1 deployer, registrar, relayer, and watcher accounts before dispatch; the existing unit checks do not yet provide one complete balance preflight. The resolver watcher account setup remains an external prerequisite.

On failure, inspect the failed unit artifact and backend journal, then rerun with the same IDs. Do not allocate new IDs or replace an Etherplan plan after a transaction may have been submitted. A resumed run repeats the unit workflows; their catalog and Terraform checks decide whether a revision is needed. The report artifact records the refs actually returned in that run. GitHub Actions has not yet executed this coordinator in this repository, so the first live CI run must also verify runner labels, AWS role trust, and environment protection rules.
