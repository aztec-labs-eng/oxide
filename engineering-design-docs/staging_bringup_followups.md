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

### Reconcile protected resources before an ephemeral destroy

Staging was created while its lifecycle was non-ephemeral, then changed to `ephemeral: true` immediately
before teardown. Terraform destroy uses the attributes already recorded on each remote resource; it
does not first apply the new lifecycle settings. The destroy runner therefore needs a pre-destroy
reconciliation phase, or a clear migration command, for mutable safety controls: ECR `force_delete`,
versioned S3 `force_destroy`, RDS deletion protection/final-snapshot policy, DynamoDB deletion
protection, Secrets Manager recovery windows, and KMS deletion windows. A newly created staging
environment with the current profile receives the ephemeral values, but an existing environment that
changes profile does not.

The preferred experiment for a future lifecycle transition is to apply the existing roots once under
the ephemeral profile, confirm that only destroy-safety attributes change, and only then run destroy.
This should be a deliberate migration operation rather than an unrestricted full environment apply:
some attributes (notably KMS deletion windows) may be immutable, and unrelated deploy graph nodes must
not be rerun merely to prepare teardown.

### Reclaim Lambda VPC ENIs before destroying resolver networking

AWS removed the resolver gateway Lambda before releasing its four VPC ENIs, leaving the resolver
security group in use. The destroy runner should wait visibly for Lambda ENI reclamation and, when an
ENI is `available` and unambiguously belongs to the deleted staging function, delete it before retrying
the security group. It must resolve exact IDs and tags/descriptions so unrelated workloads such as
Gantry are never touched.

### Make environment destroy resumable

Every retry after a late failure reran all earlier, already-empty roots because `env destroy` has no
resume/`--from` mechanism. Add per-root checkpointing or a destroy-side `--from`, and avoid passing the
full environment tfvars object to roots that do not declare those variables; the resulting warning
flood hides the useful progress and failure lines.

The final retry also failed before reaching the remaining `world pre` root because the already-destroyed
resolver step required `/oxide/staging/l1/chain-id`. A destroy step must treat absent state/handles as
already complete; otherwise recovery requires invoking the remaining Terraform root directly.

## Manual requirements observed during the 2026-08-25 teardown

These were recovery actions required for this particular first staging deployment. They are not meant
to become standing runbook steps. No broad account cleanup was used: every mutation targeted an exact
Oxide staging resource, and Gantry resources and the shared GitHub OIDC provider were left untouched.

- **Cloud Map deregistration:** deregistered instance `i-08df8721af9833561` from service
  `srv-4dcqbxdi2tmc7pga`. Version Terraform attempted to delete a service that still contained its
  fleet instance; teardown ordering must deregister instances first.
- **Relayer ECR cleanup:** force-deleted `oxide-relayer-staging`. The repository contained an image and
  retained `force_delete=false` from the old non-ephemeral profile.
- **Resolver database cleanup:** disabled deletion protection on `oxide-resolver-db-staging`, then
  deleted it without a final snapshot and with automated-backup deletion. Its old state retained
  `deletion_protection=true` and `skip_final_snapshot=false`.
- **Resolver Lambda ENI cleanup:** after the gateway function was gone, deleted available ENIs
  `eni-07876f585298a5a55`, `eni-089bd6b51cab7f867`, `eni-03df55dc47b259309`, and
  `eni-0de793d700c592c38`. AWS's asynchronous Lambda network cleanup was still holding resolver security
  group `sg-0b8f4e69f352ce627`.
- **Resolver ECR cleanup:** force-deleted `oxide-account-service-staging` and
  `oxide-resolver-service-staging`. Both contained images and retained `force_delete=false`.
- **EIF artifact bucket cleanup:** deleted the three recorded v1 object versions from versioned bucket
  `oxide-tee-eif-staging-936303389581` before deleting the bucket. Its old state retained
  `force_destroy=false`, and ordinary object deletion would not remove version history.
- **Protocol ECR cleanup:** force-deleted `oxide-tee-proxy-staging`,
  `oxide-tee-registrar-staging`, `oxide-tee-staging`, and `oxide-tee-router-staging`. They contained
  images and retained `force_delete=false`.
- **Environment manifest bucket cleanup:** deleted four historical `staging.json` versions from
  `oxide-env-manifest-staging-936303389581`. The versioned bucket retained `force_destroy=false`.
- **Deploy-ledger cleanup:** disabled deletion protection on DynamoDB table
  `oxide-deploy-ledger-staging` so the last environment substrate destroy could remove it. The table
  retained protection from the old non-ephemeral profile.
- **Final-root recovery:** invoked `world bootstrap destroy --only pre` directly after a full
  `env destroy` retry stopped at the already-empty resolver step because `/oxide/staging/l1/chain-id`
  no longer existed. The environment destroy sequence is not idempotent and cannot resume at a later
  root; the direct invocation removed only the one resource remaining in that root.

The relayer, resolver, and shared symmetric CMKs were consequently scheduled with their recorded
30-day deletion windows rather than the current ephemeral profile's seven days. Likewise, the two
Secrets Manager entries used their recorded 30-day recovery windows. This is the same profile-transition
gap, but did not block Terraform once deletion was scheduled. Signing-key stacks were deliberately
excluded from environment destroy; their key handles remain for controlled reuse or separate explicit
retirement.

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
