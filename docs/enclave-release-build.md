# Enclave build within the TEE release

The integrated [TEE release build](tee-release-build.md) coordinates this EIF
build with host/proxy bundles, registrar/router images, and a candidate release
lock. The steps below remain callable directly on the prepared runner.

The release artifact is an EIF plus a JSON manifest that binds its exact file SHA256, PCR0/1/2, Docker image ID, source commit, bridge context, and builder versions. The workflow calls `tools/deploy/bash/tee/build_enclave.sh` twice through the deploy CLI, compares the results, then calls `tools/deploy/bash/tee/publish_enclave.sh` through the same CLI to store the first EIF and its manifest in S3. The build describes each EIF; the publisher hashes the first EIF and checks matching build evidence and S3 checksums. After publication, the workflow calculates the PCR0 approval hash and simulates the Portal owner call without sending a transaction. Nitro CLI converts the Docker image to an EIF, adding the Nitro kernel and ramdisks that determine PCR0. These commands do not approve PCR0 or launch an enclave.

## Before the first release

1. Commit the complete Docker build context and run this from a clean checkout of the intended release commit. The script rejects dirty trees.
2. Prepare a native Linux x86_64 `enclave-builder` GitHub Actions runner in `aztec-ci` eu-west-2 with Docker Engine 25.0.16, BuildKit 0.32.2, Nitro CLI 1.5.0, AWS CLI, Bash, `jq`, OpenSSL, and GNU coreutils. The workflows install Foundry 1.7.1 for `cast`; install the same release for direct invocations. Install the matching Nitro CLI blobs under `/usr/share/nitro_enclaves/blobs`. Each build checks versions and the blob content hash. A future version change is a deliberate remeasurement.
3. Create a **pre-existing** S3 bucket for release artifacts and give the runner's IAM role `s3:PutObject` and `s3:GetObject` on `artifacts/enclave/*`. Configure bucket versioning and appropriate retention; deployment should read only objects referenced by a reviewed manifest. If using KMS encryption, grant the runner the KMS permissions required for S3 checksum reads. The workflow reads the bucket from the exported `infra/root` outputs (`releases_bucket`). The workflow takes the region from the environment's entry in `deployments/environments/<environment>.json` and `L1_RPC_URL` from SSM for the read-only Portal simulation. Obtain the buildx version with `docker buildx version`. Calculate the blob hash on the prepared runner with the `blobs_sha256` command in `tools/deploy/bash/tee/build_enclave.sh`; record both as `EXPECTED_BUILDX_VERSION` and `EXPECTED_NITRO_BLOBS_SHA256` in [the workflow](../.github/workflows/tee-release.yml), next to the other builder pins, and in the runner image or provisioning code.
4. Supply the four deployed bridge inputs: `PORTAL_ADDRESS` (20 byte Ethereum address), `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS` (32 byte Aztec address), and `ROLLUP_VERSION`. These are part of the image and therefore part of the measurement. Placeholder inputs only produce test artifacts.

The workflow is manually dispatched on `main` and runs only on the labeled native x86 runner. It uses that runner's AWS identity. The workflow, runner, bucket, role, and repository variables must exist before it can publish; this repository currently supplies the workflow and build script, not the AWS infrastructure.

## Build and publication

For a direct invocation on the prepared runner:

```sh
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
export PORTAL_ADDRESS=0x... L1_CHAIN_ID=... L2_TOKEN_ADDRESS=0x... ROLLUP_VERSION=...
export EXPECTED_DOCKER_VERSION=25.0.16 EXPECTED_BUILDX_VERSION=v... EXPECTED_BUILDKIT_VERSION=0.32.2
export EXPECTED_NITRO_CLI_VERSION=1.5.0 EXPECTED_NITRO_BLOBS_SHA256=...
corepack yarn deploy build_enclave dist/enclave-release/first
corepack yarn deploy build_enclave dist/enclave-release/second
corepack yarn deploy publish_enclave dist/enclave-release/first dist/enclave-release/second "$ENCLAVE_RELEASE_BUCKET"
```

Omit the publish command to keep both EIFs locally. The publish script checks
matching source commits, input context, builder fingerprint, Docker image ID,
and PCR0/1/2 before writing `release.json`. It also checks that the commit
recorded at build time matches the publication checkout. The S3 release keys
are `artifacts/enclave/<source commit>/<EIF SHA256>/oxide.eif` and
`release.json`. The EIF is uploaded first; the manifest is uploaded last. The
publisher returns a JSON receipt with the exact S3 versions and SHA256 values;
an optional fourth argument writes that receipt to a file. Conditional S3
uploads refuse to replace different bytes at an existing key. This publisher
uses S3 `PutObject`, which accepts EIFs up to 5 GB; a larger EIF needs a
multipart publisher before release.

The workflow performs two cache-free native `linux/amd64` Docker builds. Both Docker image IDs and PCR0/1/2 must match. Each build reads measurements back from its EIF with `describe-eif`. The two EIF file SHA256s are **not** required to match: Nitro EIF metadata can change without changing the measured PCRs. The manifest identifies the exact bytes to deploy, while PCR0 is the measurement to inspect for contract approval. The image is currently unsigned; if EIF signing becomes a requirement, add PCR8 and signing-key provenance to this release format.

## Current verification and limit

The reduced Dockerfile was built twice without Docker layer cache on a native `linux/amd64` EC2 host. Both image IDs and PCR0 matched. Those builds used placeholder bridge addresses and are not release artifacts. The new publication scripts and workflow have not yet run end to end because the permanent runner, bucket, and real bridge inputs have not been configured. Continue with [PCR0 approval and fleet deployment tasks](tee-approval-fleet-tasks.md) after a real manifest is published.
