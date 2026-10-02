# Deployment catalog implementation plan

Status: implemented locally. AWS plan review and the fresh end-to-end run are
pending. This is a clean cut for the next dev fleet. Existing `004` objects and
the current live fleet do not need conversion.

## End state

A checked-in bridge seed, `deployments/seeds/<environment>/<bridge ID>.json`, starts a new
deployment on its environment's chain (`deployments/environments/<environment>.json`).
After contract deployment, S3 is the catalog for cross-workflow inputs and
outputs. Workflows may use temporary local JSON files while they run, but no
workflow relies on a checked-in fleet selection or a GitHub artifact from a
previous workflow. ECR continues to store registrar and router images.

The releases bucket remains private. Jobs and running services use their AWS
roles to read S3 objects. Public CDN access comes after a successful
end-to-end run of the whole stack; it is not a dependency of this change. The
existing CloudFront distribution exposes only `manifest/*` today.

Each immutable reference has `{path, sha256}`. `path` is the full key relative
to the catalog root, for example
`oxide-poc/dev/deployments/host/<host-release-id>/<json-sha>.json`. Today the
reader resolves it against the configured private S3 bucket. Later it can
resolve the same path against the public CDN URL. The publisher writes a
SHA-named key only if absent, and every reader hashes the fetched bytes. S3
version IDs remain useful storage metadata, but are not needed in these
consumer references. Use `oxide-poc/<environment>/` as the common key prefix:

| Record or artifact | S3 key after the prefix |
| --- | --- |
| Core contract receipt | `deployments/bridge/<bridge-id>/<json-sha>.json` |
| Host release | `deployments/host/<host-release-id>/<json-sha>.json` |
| Registrar image record | `deployments/service/registrar/<json-sha>.json` |
| Router image record | `deployments/service/router/<json-sha>.json` |
| Verified fleet deployment | `deployments/fleet/<fleet-id>/<json-sha>.json` |
| Last verified fleet pointer | `deployments/fleet/<fleet-id>/current.json` |
| L2 token artifact | `artifacts/contracts/l2-token/<file-sha>/OxideToken.json` |
| EIF | `artifacts/host/eif/<file-sha>/oxide.eif` |
| Host runtime bundle | `artifacts/host/runtime/<file-sha>/host-runtime.tar.gz` |
| Proxy bundle | `artifacts/host/proxy/<file-sha>/proxy.bundle` |

The SHA-named objects are immutable. `current.json` is the sole mutable
selection pointer; it contains a `{path, sha256}` reference to a verified
fleet record. Readers fetch the pointer fresh; its publisher uses a
conditional update so another deployment cannot silently overwrite it. The
bucket's version history also records each pointer update.

The core receipt keeps its existing deployment facts, including the Portal
creation proof and L2 token artifact reference. The host release combines the
current private manifest and deployment lock: core reference, host release ID,
source/build identity, EIF reference and measurements, runtime reference, and
proxy reference. It contains no AMI. Each service record contains its name,
source commit, and ECR image digest. The fleet deployment record contains the
selected core, host and service references, resolved AMI, applied outputs, and
readiness result. It records what was deployed rather than supplying inputs to
the first deployment.

## Workflow handoffs

| Stage | Input | Output |
| --- | --- | --- |
| Core contracts | Checked-in seed, environment chain and deployment secrets | L2 token artifact and core receipt |
| Host build | Core receipt `{path, sha256}` | EIF, runtime, proxy, and one host release reference |
| Service build | `registrar`, `router`, or `both` | Selected ECR digest(s) and one S3 record per image |
| PCR0 approval | Host release `{path, sha256}` | On-chain approval and transaction evidence; no additional catalog JSON |
| Fleet deploy | Fleet ID and core/host/service `{path, sha256}` refs for a first run; `current.json` plus explicit component overrides for an update | Temporary Terraform inputs, then verified fleet record and `current.json` |

The host build and the selected service builds can run in parallel after core.
Service images are reusable: their build does not need to embed a fleet or core
receipt. At deploy time the service lane reads the selected core receipt for
Portal/token configuration and the selected host release for attestation
checks. The host release must name that same core receipt. A service-only
deployment keeps the selected host and AMI; a host-only deployment keeps the
selected service image records.

## Implementation sequence

1. **Catalog keys and checks.** Put the common prefix, catalog-base resolver,
   and hash checks in the existing deployment-tool helpers. Change
   [`core_receipt.ts`](../tools/deploy/src/core_receipt.ts) and
   [`publish_l2_token_artifact.ts`](../tools/deploy/src/publish_l2_token_artifact.ts)
   to publish at the new keys. Keep the current core deployment logic and
   receipt facts.
2. **One host release.** Keep the two-build EIF comparison. Change the
   [`tee_release_*`](../tools/deploy/bash/tee/tee_release_prepare.sh) scripts,
   [`publish_enclave.sh`](../tools/deploy/bash/tee/publish_enclave.sh), host
   bundle publisher, and [`release_schema.ts`](../tools/deploy/src/release_schema.ts)
   to publish the artifacts and one host JSON. Remove the separate manifest,
   lock, lock reference, and AMI selection from the build path. Make PCR0
   simulation and approval read the host release.
3. **Independent service releases.** Finish
   [`tee-services.yml`](../.github/workflows/tee-services.yml) and its image
   script so a dispatch can select registrar, router, or both. Publish a small
   S3 record only after each selected image is available by ECR digest. One
   failed image build must not publish a record for that image.
4. **Runtime and Terraform readers.** Update
   [`boot-tee`](../tee-host/bin/boot-tee), registrar
   [`verification.ts`](../yarn-project/tee-registrar/src/verification.ts), the
   [`releases`](../infra/tee/releases/main.tf) and
   [`services`](../infra/tee/services/runtime.tf) Terraform roots, and their
   IAM policies to consume the host record. Preserve the checks of the EIF
   hash, measured PCRs, and bridge identity. Resolve the host AMI when
   preparing a fleet deployment and pass it to Terraform.
5. **Remote fleet selection and result.** Replace the repo fleet-file input in
   [`tee-infra.yml`](../.github/workflows/tee-infra.yml),
   [`prepare_tee_tfvars.sh`](../tools/deploy/bash/tee/prepare_tee_tfvars.sh),
   and [`apply_tee.sh`](../tools/deploy/bash/tee/apply_tee.sh). Fetch and
   validate the selected S3 records, construct temporary per-root inputs, and
   apply only the roots needed for the selected change. Keep the existing
   bootstrap and registrar-secret-seeding stages for a new fleet. After
   successful readiness checks, publish the immutable fleet record and update
   `current.json`. Serialize updates per fleet so concurrent deployments
   cannot silently replace one another's selection. A failed rollout leaves
   `current.json` unchanged.
6. **Remove obsolete handoffs and update docs.** Remove the uncommitted
   `deployments/fleet/<fleet-id>.json` approach and the old combined-receipt
   publisher. Update the host build, approval, infrastructure, and fresh-run
   docs to show the actual S3 references and commands. Keep local JSON only
   as temporary job data or evidence.

The current worktree contains an unfinished fleet-file implementation from
the earlier design. Rework those edits as part of this change; do not layer a
second selection path on top.

## Verification before touching the live stacks

- Test publication idempotence and rejection of changed object bytes, a wrong
  hash, prefix, component identity, or mismatched core/host pair.
- Run host boot, registrar verification, and PCR0 approval tests against the
  combined host record. Validate Terraform and review plans for first deploy,
  service-only change, and host-only change. Lint the workflows.
- Confirm that a failed readiness check cannot advance `current.json` and
  that a second run can start from the last verified selection.

## Fresh end-to-end run after implementation

1. Inventory the applied non-root Terraform states and retain their state
   snapshots and a compatible checkout for destruction. Destroy existing
   non-root stacks in reverse dependency order: TEE releases, services,
   platform; then any applied resolver and relayer runtime/foundation roots.
   Preserve the root bucket, keys, ECR, certificates, and other root resources.
   Historical on-chain contracts remain historical deployments.
2. Create a fresh target ID and run the real core workflow entry points.
   Check that the L2 artifact and core receipt appear at the new keys.
3. Run the host build and registrar/router builds from that core handoff.
   Review all S3 references and ECR digests; approve PCR0.
4. Apply the new fleet using those remote references: platform, service
   bootstrap, funded registrar secret, service start, and host pool. Check
   host registration, READY state, and the public sealed RPC response. Run
   the remaining non-root stack stages and their own readiness checks for a
   whole-stack end-to-end result.
5. Verify the immutable fleet record and `current.json` describe the running
   components and AMI. Exercise a service-only image update and confirm the
   host plan has no changes. Exercise host selection independently and confirm
   the service image selections remain pinned.

Only after that whole-stack run should we plan public CDN delivery for the
catalog. At that point the access policy and cache behavior can be chosen
against records and consumers that have already been exercised through AWS.
