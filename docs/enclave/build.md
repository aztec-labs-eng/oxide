# Build and measure the image

The enclave image is reproducible. The same commit gives the same Enclave Image File (EIF) and the same PCR0. Anyone can thus check that a registered enclave runs the published code.

## What goes into the image

`enclave/Dockerfile` builds the image from the repository root in three stages:

1. A Rust stage builds `nsm-attest`, the helper that asks the Nitro Security Module for attestations, as a static binary.
2. A Node stage builds `@oxide/oxide-lib-tee` and `@oxide/tee-enclave`.
3. A slim runtime stage holds the compiled code, the helper and `socat`. It has no outbound network.

The base images are pinned by digest, the Debian packages come from a dated snapshot, and Cargo uses its lockfile. `SOURCE_DATE_EPOCH`, the locale and the time zone are fixed. A change to any of these, or to `oxide-lib-tee` or `tee-enclave`, changes the PCR0. The image takes no deployment parameters, because each request names its portal.

## The release build

Aztec Labs builds each enclave release in the `tee-release.yml` workflow on a pinned builder, with pinned Docker, BuildKit and `nitro-cli` versions. The release records the EIF and its PCR0, PCR1 and PCR2. A release with a PCR0 that a `TeeRegistry` accepts can then be published to a public, content-addressed artifact store, after a check of that registry on L1.

## Check the measurement

`nitro-cli build-enclave` prints the measurements of an EIF, and `nitro-cli describe-eif` prints them again for an existing file. The `TeeRegistry` stores the keccak256 hash of the raw 48-byte PCR0. Compare:

```bash
PCR0=<96 hex characters from nitro-cli>
cast keccak 0x$PCR0
cast call $TEE_REGISTRY 'PCR0_HASH()(bytes32)' --rpc-url $L1_RPC_URL
```

If the two hashes differ, the image is from a different commit or build, and the registry will reject its enclaves. A `TeeRegistry` accepts one PCR0 for life. A new enclave image needs a new bridge factory, and so new portals.

A debug-mode enclave reports an all-zero PCR0. The `TeeRegistry` constructor rejects that value.
