# Staging v1 bring-up follow-ups

This ledger records defects and operational gaps observed during the first full `staging` / `v1`
bring-up on 2026-08-25. It separates fixes already on the overhaul branch from work carried on another
branch and work that still needs an owner. Do not turn expected one-off deployment latency into a bug:
the L1-to-L2 TEE registration wait and Cloud Map's best-effort post-registration health flip both
completed successfully.

## Open

### Pin manifest writes to the environment KMS key

The 2026-08-25 staging publisher set `ServerSideEncryption: aws:kms` without `SSEKMSKeyId`. S3 therefore encrypted new manifest objects with the AWS-managed `alias/aws/s3` key instead of the bucket's customer-managed default key. CloudFront OAC could not decrypt those objects and public verification failed with HTTP 403. Retrying publication repeated the write and reproduced the failure.

Every manifest write must provide the environment customer-managed key ARN explicitly and enable the S3 bucket key. The static-site bucket policy must reject writes that omit that key ARN or name another key. Unit tests must cover the exact S3 encryption headers and reject `alias/aws/s3`; an AWS integration check should publish through CloudFront and prove the public object returns HTTP 200.

### Simplify public manifest paths and identify the release network

Review the public manifest layout and migrate it to `/<env>.json`, `/deployments/<env>/<version>-<timestamp>.json`, and `/releases/<mainnet|testnet>/<version>.json`. The release document must write `mainnet` or `testnet` near its top so clients can reject a release from the wrong network before resolving its artifacts or deployments. Define the field name and schema placement explicitly, update generated schemas and examples, preserve unambiguous immutable deployment identities, and document redirect or compatibility behavior for existing URLs.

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

### Consider immediate secret deletion for ephemeral teardown

Consider `--force-delete-without-recovery` for Secrets Manager inputs owned by an ephemeral environment after teardown confirms that replacement values exist or are intentionally discarded. The 2026-08-25 teardown scheduled `oxide/staging/l1-rpc-url` and `oxide/staging/etherscan-api-key` for 30-day deletion. The next bring-up could not create replacements because AWS retained both names. Restoring and importing the old secrets also did not complete recovery because their previous KMS key was pending deletion and could not decrypt them during the required key migration.

Any implementation must target exact secret ARNs, refuse production environments, require `lifecycle.ephemeral: true`, and wait until `DescribeSecret` returns `ResourceNotFoundException`. The teardown must report that every retained secret version becomes unrecoverable. This path prevents a later bring-up from inheriting reserved names and an unusable KMS dependency.

The isolated teardown fix adds `env purge-secret-residue` as the final `secret-residue` destroy step after every Terraform root. It lists only the exact `oxide/<env>/` prefix, requires matching `oxide:env` and `oxide:managed-by=terraform` tags, restores entries already pending deletion, force-deletes them without recovery, and waits until every exact ARN returns `ResourceNotFoundException`. Retained registry key material uses different names and is outside this prefix.

### Revoke retained-key workload grants before deleting roles

Protocol and resolver signing keys intentionally outlive an ephemeral environment, but their workload grants name deploy roles that environment teardown deletes. Deleting a role does not remove its KMS grants, and recreating the same role name does not make those stale grants safe or useful. Teardown must enumerate grants on the exact retained key ARNs, revoke only grants for the environment-owned workload role ARNs while those roles still exist, and verify no matching grants remain before deleting the roles.

Keep human, operator, and GitHub grants outside this cleanup. Prefer separating retained key ownership from ephemeral workload-access state so Terraform can destroy and recreate access without touching key material. The cleanup must use the configured grant-retiring principal, report every key and grant ID, and refuse ambiguous principals or keys outside the environment registries.

The isolated teardown fix adds `env revoke-key-grants` as an idempotent `key-grants` destroy step before any bootstrap tree. It resolves only aliases declared by the tracked protocol and resolver registries, accepts only their exact environment deploy-role ARNs, revokes matching grant IDs, and verifies their disappearance before role destruction continues.

### Batch Parameter Store cleanup and tolerate throttling

The 2026-08-26 destroy completed the version Terraform and relayer-host removal, then Parameter Store throttled the sequence of individual version-parameter deletions after the SDK exhausted three retries. A retry cleared more parameters but throttled again on the final publication markers. Delete version parameters through the ten-name `DeleteParameters` API, preserve idempotent missing-name behavior, and configure the state client for adaptive retries with a larger attempt budget. This is Parameter Store cleanup and is unrelated to remote-builder SSM Run Command.

### Clear resolver service staging markers during teardown

The completed 2026-08-26 environment destroy left three resolver staging parameters that referenced a deleted host and deleted ECR repositories. Resolver service teardown must batch-delete `staged/svc-host-instance-id`, `staged/resolver-image`, and `staged/account-image` after Terraform and Lambda ENI cleanup succeed. Retained signer registries, seed inputs, and on-chain contract records remain outside this operational cleanup.

### Prebuild and publish the remote-builder AMI out of band

The throwaway remote builder currently starts from stock Ubuntu 24.04 and installs Docker, Buildx, AWS CLI, Node, Go `yq`, Foundry, Aztec, and native build packages on every invocation. Build an immutable versioned builder AMI out of band, pin every tool version, validate the normal cold-checkout preflight, and publish its regional AMI ID through an account-level SSM parameter. The image must contain no credentials, repository checkout, secrets, or build output; retain stock-Ubuntu bootstrap only as an explicit recovery path.

### Export BuildKit cache and remote-build the TEE source base

Add authenticated BuildKit registry cache import and export for trusted Oxide ECR repositories using `mode=max` and immutable source or toolchain cache keys. Image digests remain the deployment boundary; cache metadata is acceleration only. Once deploy-time enclave construction imports the same cache, build the source-only TEE runtime base remotely while retaining portal-bound EIF layers and measurement verification locally. Prove reproducibility across separate clean builders before enabling this by default.

### Promote the TEE host AMI to shared regional substrate

The Nitro host recipe contains no environment secret, application artifact, portal address, chain identifier, or version identifier. Move its Image Builder recipe, roles, and versioned AMI publication into out-of-band regional account substrate, publish the approved AMI ID through shared SSM, and keep environment teardown unable to deregister it. Record provenance and validation, retain prior approved versions for rollback, and use private AMI sharing or regional copies across accounts and regions.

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

## Implemented on `rq/protocol-retirement` (awaiting live validation)

- Inactive version teardown retains its manifest record and append-only deployment history. The
  active last-version path in `env destroy` conditionally removes only that version, preserves other
  versions and the shared block, waits for its CloudFront invalidation, and proves the public manifest
  no longer advertises it before destroying runtime resources.
- Teardown paginates through and deregisters all recorded Cloud Map instances before Terraform runs;
  missing services or instances are idempotent, and the Terraform service has `force_destroy` as a
  lost-handle backstop.
- Standalone teardown refuses versions referenced by the resolver's completed or pending cutover
  state before confirmation or mutation. Cutover writes durable version/deployment intent before its
  first on-chain mutation and clears it only after both live pointers persist. The
  explicit last-version path belongs to ephemeral `env destroy`: it stops and disables the shared
  watcher, removes its container, clears all resolver liveness markers, and then continues the
  complete teardown and higher environment destroy.
- Complete teardown now classifies `deployment-start-checkpoint` with the derived L1/L2 outputs and
  tests that it is removed. Seed inputs remain retained by design.
- Destroying the resolver services stack reclaims the gateway's Lambda interfaces, where the function
  was just removed and the wait costs nothing. It waits for AWS to release them, deletes only a
  `lambda` interface that is attached to nothing and names that function, and refuses with the exact
  identifiers when anything else holds the security group. An unrelated workload is never deleted.
- `env destroy` steps have stable ids, and a failed step names the `--from <step>` that resumes at it.
  A retry no longer replays the roots it already emptied.
- Destroying the resolver services stack no longer requires the shared L1 handles. Terraform still
  needs a value for each declared variable, so absent inputs become placeholders rather than a refusal
  that leaves the last root reachable only by direct Terraform invocation.
- Each Terraform root now receives only the tree inputs it declares. The undeclared-variable warning
  block no longer buries the progress and failure lines of a long destroy.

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
