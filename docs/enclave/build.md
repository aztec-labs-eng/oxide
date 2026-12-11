# Build the image

The enclave image is reproducible. The same commit gives the same Enclave Image File (EIF) and the same PCR0. Anyone can thus check that a registered enclave runs the published code.

## What goes into the image

`enclave/Dockerfile` builds the image from the repository root in three stages:

1. A Rust stage builds `nsm-attest`, the helper that asks the Nitro Security Module for attestations, as a static binary.
2. A Node stage builds `@oxide/oxide-lib-tee` and `@oxide/tee-enclave`.
3. A slim runtime stage holds the compiled code, the helper and `socat`. It has no outbound network.

The base images are pinned by digest, the Debian packages come from a dated snapshot, and Cargo uses its lockfile. `SOURCE_DATE_EPOCH`, the locale and the time zone are fixed. A change to any of these, or to `oxide-lib-tee` or `tee-enclave`, changes the PCR0. The image takes no deployment parameters, because each request names its portal.

## Build

Build on a Linux x86_64 machine with Docker, Docker Buildx and `nitro-cli`. A Nitro-capable EC2 instance works, and you can use the host that will run the enclave. Check out the commit of the release whose PCR0 the `TeeRegistry` accepts, with a clean work tree.

`deployer/bash/tee/build_enclave.sh` builds the Docker image and converts it to an EIF. It refuses to run unless your toolchain matches the pinned versions, because a different Docker, BuildKit or `nitro-cli` can give a different PCR0. Use the versions that `.github/workflows/tee-release.yml` pins for that commit:

```bash
export EXPECTED_DOCKER_VERSION=29.8.2
export EXPECTED_BUILDX_VERSION=v0.36.1
export EXPECTED_BUILDKIT_VERSION=0.32.2
export EXPECTED_NITRO_CLI_VERSION=1.5.0
export EXPECTED_NITRO_BLOBS_SHA256=9f2473748e0c953194d30d7a2708887875ac58ba1918406353b405909485772e

bash deployer/bash/tee/build_enclave.sh ~/oxide-eif
```

The script writes `~/oxide-eif/oxide.eif`, `~/oxide-eif/measurements.json` (PCR0, PCR1 and PCR2) and `~/oxide-eif/source.commit`. Write the output outside the repository: the script stops if the work tree is not clean.

## Check the measurement

The `TeeRegistry` stores the keccak256 hash of the raw 48-byte PCR0. Compare:

```bash
PCR0=$(jq -r .PCR0 ~/oxide-eif/measurements.json)
cast keccak 0x$PCR0
cast call $TEE_REGISTRY 'PCR0_HASH()(bytes32)' --rpc-url $L1_RPC_URL
```

If the two hashes differ, the image is from a different commit or build, and the registry will reject its enclaves. A `TeeRegistry` accepts one PCR0 for life. A new enclave image needs a new bridge factory, and so new portals.

A debug-mode enclave reports an all-zero PCR0. The `TeeRegistry` constructor rejects that value.
