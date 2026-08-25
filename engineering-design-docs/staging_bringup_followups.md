# Staging v1 bring-up follow-ups

This ledger records defects and operational gaps observed during the first full `staging` / `v1`
bring-up on 2026-08-25. It separates fixes already on the overhaul branch from work carried on another
branch and work that still needs an owner. Do not turn expected one-off deployment latency into a bug:
the L1-to-L2 TEE registration wait and Cloud Map's best-effort post-registration health flip both
completed successfully.

## Open

### Deregister Cloud Map instances before destroying a version stack

The first `protocol teardown --complete` partially destroyed the v1 stack, then Terraform failed to
delete its Cloud Map service with `ResourceInUse: Service contains registered instances`. Teardown
discovers tagged EC2 hosts but does not remove the corresponding Cloud Map records before asking
Terraform to delete the service. Before stack destruction it should enumerate and deregister every
instance from the recorded service, wait for those operations, and remain idempotent when a preceding
attempt already removed some infrastructure.

### Unpublish a version before or during complete teardown

`oxide protocol teardown --complete` destroys the version stack and clears its state, but leaves the
version in the public environment manifest. A successfully torn-down version can therefore remain
advertised to clients. Teardown should remove the version with a conditional manifest write before
destroying its serving infrastructure, or refuse until an explicit unpublish has succeeded. It should
also invalidate CloudFront and prove the public manifest no longer names the version.

Evidence: `protocol:publish-version` declares no inverse in `env_graph.ts`, with the current note that a
torn-down version stays advertised.

### Refuse or reverse teardown of the resolver's active version

After v1 teardown, `/oxide/staging/resolver/live-version` still named `v1`, and the shared resolver
services/on-chain record still represented the cutover even though the version fleet and relayer were
gone. A version teardown should either require a prior cutover to another standing version, provide an
explicit last-version retirement path that stops the watcher and removes the live marker, or refuse
before changing infrastructure. Silently leaving the control-plane pointer on a retired version is not
a complete inverse.

### Define and enforce complete-teardown state retention

`protocol teardown --complete` cleared the L1/L2 outputs and ledger but retained
`/oxide/staging/versions/v1/deployment-start-checkpoint`. This does not make the version count as staged
because `listStagedVersions` keys only on `/fleet`, but it conflicts with the command's claim that all
host-independent outputs are cleared. Either classify the checkpoint as a documented seed input or add
it to `L1_L2_OUTPUT_KEYS` and test its removal.

### Drain launch-hook-held instances deterministically

`fleet-launch` lowers an ASG to zero and waits 20 minutes, but an instance already held in
`Pending:Wait` by the one-hour `oxide-registrar` launch hook can outlive that drain timeout. The first
staging recovery required an operator to complete the launch action with `ABANDON`; its subsequent
termination hook also made progress opaque.

The drain path should identify launch-hook-held instances that belong to the capacity reduction,
abandon those launch actions, and report lifecycle state transitions. It must not abandon healthy
registrations merely because they are slow.

### Make registrar-only recovery a supported deployment operation

The registrar runtime fix had to be shipped by pushing a unique immutable ECR tag and directly updating
the Lambda. That created temporary Terraform drift and required manual lifecycle-action recovery. Add a
registrar-only image rollout that:

- always produces or requires a fresh immutable tag;
- verifies the resolved Lambda digest after the update;
- updates the desired Terraform input/state without rebuilding the EIF;
- preserves the approved PCR0 after portal ownership has been renounced; and
- documents when to recycle a held fleet instance.

Never require `enclave-fleet --force` for a registrar-only change: rebuilding the EIF after ownership
renunciation can produce a PCR0 that can no longer be approved.

### Increase registrar cold-start margin

The repaired 4 GiB registrar image timed out once at Lambda's approximately ten-second init boundary,
then initialized in 8.6 seconds on retry. Its handler subsequently used about 924 MiB and completed in
roughly 278 seconds. Reduce import/startup work or otherwise make cold starts reliably fit within the
init window. Keep the registration flow resumable because the on-chain work itself is legitimately
long-running.

### Reconcile FPC funding latency with automated apply

The testnet FPC caller bounty ramps for up to 24 hours, while `env:fund-fpc` waits ten minutes by
default. A full automated apply can therefore stop even when the pool, relayer, and funding route are
healthy. Make this node explicitly resumable/non-blocking, provide a deliberate initial bounty policy,
or persist enough progress that the graph can report `waiting` instead of `failed`.

### Fail fast on unusable GitHub Packages credentials

The image scripts check only that `GITHUB_PACKAGES_TOKEN` is non-empty. A placeholder, expired token, or
an unexported replacement survives that check and fails later inside `yarn install` as an anonymous
user. Add a credential preflight that distinguishes unset, invalid, missing `read:packages`, and missing
organization SSO authorization without printing the token.

### Remove the deprecated Cloud Map health threshold argument

Terraform's AWS provider reports `health_check_custom_config.failure_threshold` as unsupported and
always fixed to one. Remove the argument before the provider's next major version removes the schema
field.

## In flight on `rq/build-layer`

### Stop tracking the build record

Commit `b12dc022` removes `.oxide-build/digest.json` from Git tracking. The file is already ignored, but
the PoC squash committed it before that ignore rule existed. Because build digest calculation includes
modified tracked files and `recordBuild` rewrites this marker after calculating the digest, every record
self-invalidates and dirties image tags. The fix has been proved with `oxide build --record` followed by
`oxide build --check`.

### Move image construction out of deploy-time apply

Commits including `22bcf34c` and `cfa69bf8` make the build layer own container images and have deploys
push pre-built images. This addresses the hour-scale local builds, Docker Desktop memory exhaustion,
and long silent deploy nodes observed during staging. Preserve the progressive per-node logging already
on the overhaul branch.

### Correct the relayer local image name

Commit `6bb975ab` removes the doubled prefix from the relayer's local image name. Carry it with the build
layer integration.

## Fixed on `rq/oxide-deploy-overhaul`

- `b22ff40d` copies `infra/environments.yaml` from the registrar builder into the Lambda runtime image.
- `a94e4855` makes the environment contract available in the registrar builder stage.
- `310abd49` streams parallel node logs, prints plan checks progressively, preserves blank optional
  env-file values, makes ENS preconditions profile-driven, and closes first-run L2 dependencies.
- `164ff1d8` declares `aztec-labs.com` as the external parent for
  `staging.flocker.aztec-labs.com`; delegation checks query `1.1.1.1`.
- `08827a04` and `fe015ec4` close the staging configuration, funding, and bring-up gaps found before the
  first apply.

## Observed but not a defect

- Cloud Map registration succeeded and the enclave was discoverable as `HEALTHY`. The best-effort
  custom health update briefly returned `ServiceNotFound`; the code intentionally tolerates this
  post-registration propagation race and the probe reasserts health.
- Nitro certificate staging, L1 `registerTee`, L1-to-L2 message consumption, and the real L2 proof took
  several minutes but completed within the registrar's retry/heartbeat model.
