# Integrated TEE release build

The manually dispatched [TEE release workflow](../.github/workflows/tee-release.yml)
builds an EIF twice, builds the parent host and proxy bundles, builds the
registrar and router images, publishes the artifacts, runs the read-only PCR0
approval simulation, and prepares a TEE release lock. It uses one clean commit
for all components. The workflow does not send an owner transaction or apply
Terraform.

The separate [PCR0 approval workflow](tee-release-approval.md) consumes the
published manifest reference and can submit and verify the owner transaction
after review. It runs before the Terraform host release deployment.

## Inputs and prerequisites

Dispatch on `main` with the `core_receipt_reference` from the core deployment
artifact. The reference contains `bucket`, `key`,
`versionId`, and `sha256`; the workflow fetches that exact private S3 version,
checks its hash and on-chain Portal binding, and takes the Portal address, L1
chain ID, L2 token, and rollup version from it. These values are baked into
the EIF. The core receipt reference is the only dispatch input. After
validation, the workflow publishes both the candidate lock and its receipt to
the private releases bucket.

The workflow derives `fleetId` from the receipt's `bridgeId` by replacing the
`brg-` prefix with `flt-` (for example, `brg-dev-cust-003` becomes
`flt-dev-cust-003`). A fleet is the shared TEE infrastructure. Each release is
a separate host pool within that fleet, so `enclaveId` is distinct. The
workflow appends a 12-character hash of the fleet ID, source commit, core
receipt hash, AMI ID, EIF, host and proxy bundles, and service image IDs to the
fleet ID, replacing `flt-` with `enc-`. A rerun with the same artifacts produces the same enclave ID; a
changed build or AMI gets a new one.
The workflow reads the current parent-host AMI from
`/oxide/dev/shared/tee-host/ami` before building and validates that it is a
private, available x86_64 image owned by the dev account in `eu-west-2`.

The labeled Ubuntu x86_64 runner needs Node 24, Docker Engine 25.0.16,
BuildKit 0.32.2, Nitro CLI 1.5.0 with pinned blobs, AWS CLI, `jq`, GNU
coreutils, OpenSSL, and Foundry `cast`. The two EIF builds remain cache-free.
The workflow runs at most two Docker builds concurrently on the 8-core, 32 GiB
runner: first EIF with registrar, then second EIF with router. Host and proxy
bundles build alongside the first wave. The EIF image IDs, measurements,
builder fingerprints, inputs, and build-time source commits must match before
publication starts.

Configure repository variables `ENCLAVE_RELEASE_BUCKET`,
`ENCLAVE_BUILDX_VERSION`, `ENCLAVE_NITRO_BLOBS_SHA256`,
`TEE_REGISTRAR_ECR_REPOSITORY`, and `TEE_ROUTER_ECR_REPOSITORY`. Set the
`ENCLAVE_L1_RPC_URL` secret for the read-only Portal simulation. Both ECR repositories must
already exist in `eu-west-2` with immutable tags. The runner's AWS identity
needs `ssm:GetParameter` for `/oxide/dev/shared/tee-host/ami` and
`ec2:DescribeImages`, plus the S3 read/write/checksum permissions for `artifacts/enclave/*`,
`artifacts/tee-host/*`, and `deployments/dev/enclave/*`, read access to the pinned
`deployments/*/bridge/*/*.json` core receipt and releases KMS decryption,
plus ECR image push, describe, and
batch-get permissions. This repository does not create those buckets,
repositories, or runner credentials.

## Outputs and deployment handoff

The workflow artifact contains the pinned `core.json` and `core-ref.json`,
`dist/tee-release/release-receipt.json`, the
candidate `lock.json`, the component publication receipts, and the owner
simulation. The EIF and manifest publisher returns exact S3 object versions
and SHA256 values. The service image receipts contain immutable
`repository@sha256:...` references. The lock selects the manifest, host and
proxy bundles, and AMI; registrar/router image digests remain separate inputs
to [the services stack](../infra/tee/services/README.md).
The TEE release receipt records the consumed core receipt reference, fleet ID,
enclave ID, and its own source commit. Rebuilding TEE from a later commit does
not rewrite the core receipt.
The receipt's `enclave.manifest` is an S3 reference to the private TEE
`release.json`, which records the EIF key, PCR measurements, bridge context,
and builder details. It is separate from the future public document under
`manifest/dev/v5/`.

The candidate lock is uploaded under
`deployments/dev/enclave/<enclave-id>/locks/<lock-sha256>.json`; the combined receipt is uploaded under
`deployments/dev/enclave/<enclave-id>/receipts/<receipt-sha256>.json`. Each has
an exact `{bucket,key,versionId,sha256}` reference. The
[`infra/tee/releases`](../infra/tee/README.md) Terraform root accepts that
reference through `lock_refs` and verifies the exact version's SHA256 before
decoding it. A deploy plan should use this reviewed reference, rather than
selecting the current S3 version by enclave ID alone.

## Local commands

The workflow calls the same Bash utility that an operator can run on a
prepared Linux x86_64 machine from a clean checkout. Provide the same
environment variables as the workflow, especially `CORE_RECEIPT_REFERENCE`,
`ENCLAVE_RELEASE_BUCKET`, `L1_RPC_URL`, the ECR repository names, and the
pinned builder versions. Use `AWS_PROFILE=zkmoney-dev` locally if needed.
Each phase writes its intermediate files under ignored `dist/`:

```sh
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
bash tools/deploy/bash/tee/tee_release_prepare.sh
bash tools/deploy/bash/tee/tee_release_build.sh
bash tools/deploy/bash/tee/tee_release_publish.sh
bash tools/deploy/bash/tee/tee_release_finish.sh
```

The finish phase verifies the exact manifest S3 version and source commit,
publishes the candidate lock, and publishes its receipt. Publication does not
approve PCR0 or apply Terraform.
