# Staging bringup handoff

## Scope

- Branch: `rq/oxide-deploy-overhaul`
- Environment: `staging`
- AWS profile: `audit-ci`
- AWS account: `936303389581`
- AWS region: `us-east-1`
- Release version: `v1`

## Current handoff

- Account prerequisites are ready.
- No active `oxide-svc-staging-host` EC2 instance exists.
- No resolver cutover is pending.
- Stale resolver `live-version=v1` remains in SSM.
- Resolver apply now auto-heals that marker only when no service host is active.
- A pending cutover or active service host stops auto-healing.
- Environment plan exits nonzero for blockers and warns for repairable liveness.
- AWS Identity Center callers now match configured operator roles correctly.
- No AWS resources or SSM values changed during this review.
- The deployment suite passes: 21 suites and 199 tests.

## Prepare

```bash
cd /Users/randyquaye/Documents/Work/resources/repos/code/oxide
git switch rq/oxide-deploy-overhaul
git pull --ff-only
git status --short

export AWS_PROFILE=audit-ci
export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=us-east-1
aws sso login --profile audit-ci
aws sts get-caller-identity
```

Require a clean checkout and account `936303389581` before continuing.

## Prepare private inputs

```bash
cp .env.staging.example /secure/path/.env.staging
chmod 600 /secure/path/.env.staging
```

Populate the required staging values without placing secrets on command lines.

- Set `AWS_PROFILE=audit-ci`.
- Set `DEPLOY_VERSION=v1`.
- Set the resolver node URL.
- Set every required group-owned secret.
- Set the external funder key and matching address.
- Set the ENS domain, registry, and registry version.

## Build and read-only gate

```bash
./oxide prerequisites check --env staging --json
./oxide build --host-only
./oxide env plan --env staging --version v1
```

Proceed only when:

- Prerequisites report `ready: true`.
- Plan reports zero blocking preconditions.
- Resolver liveness is either complete or advisory-only.
- `resolver-cutover-settled` reports `ok`.
- ENS configuration passes validation.

The remote image build remains a coordinator node during apply.

## Bring up staging

Use serial execution for the first run.

```bash
./oxide env apply \
  --env staging \
  --version v1 \
  --env-file /secure/path/.env.staging \
  --fund-to-target \
  --serial
```

Do not pass `--yes` on the first run. Confirm the coordinator prompt interactively.

`--fund-to-target` deliberately refills every managed funding role below its configured target instead of
waiting for the lower threshold. The funding preflight still verifies the aggregate transfers and gas before
broadcasting.

Expected liveness recovery during `resolver:apply`:

- The coordinator warns about incomplete `v1` liveness.
- Resolver apply queries active service hosts.
- No active host permits removal of orphaned liveness markers.
- Resolver services then apply as a cold environment.
- Final cutover writes complete liveness for the published deployment.

Expected ENS work during `resolver:apply`:

- Resolver seed records the configured ENS domain, registry, and version.
- The ENS step assigns the environment AccountRegistry as the domain resolver.
- An existing correct resolver assignment remains unchanged.

## Failure recovery

- Stop when any node fails.
- Preserve the checkout and private input file.
- Use the exact `--from` node printed by the coordinator.
- Re-run with the same environment, version, input file, and `--serial`.
- Do not delete resolver SSM markers manually.
- Do not run resolver apply when `resolver-cutover-settled` fails.
- Resume the named resolver cutover when a pending cutover exists.

Example resume:

```bash
./oxide env apply \
  --env staging \
  --version v1 \
  --env-file /secure/path/.env.staging \
  --serial \
  --from <printed-node>
```

## Acceptance checks

```bash
./oxide prerequisites check --env staging --json
./oxide env plan --env staging --version v1

aws ec2 describe-instances \
  --region us-east-1 \
  --filters Name=tag:Name,Values=oxide-svc-staging-host \
  --query 'Reservations[].Instances[].{Id:InstanceId,State:State.Name}' \
  --output table
```

Accept the bringup when:

- Environment plan exits zero.
- Plan reports zero blocking preconditions.
- Resolver liveness warning is gone.
- The ENS domain resolves through the environment AccountRegistry.
- The built-in protocol smoke node completed successfully.
- Resolver cutover completed for `v1` and its published deployment.
- Resolver services host reports `running`.

## Abort boundary

- Before cutover, fix and resume the failed node.
- During pending cutover, resume or deliberately roll back that cutover.
- Use environment destroy only for an explicitly approved full teardown.
