# Verifying a published PCR0

Anyone can rebuild the enclave from source and check that the result measures the published PCR0. The attestation document a running enclave returns contains its PCR0. If your rebuild produces the same value, the fleet runs exactly the code you built.

## What you need

- Docker with buildx. No Nitro hardware: `nitro-cli build-enclave` only talks to the Docker daemon.
- A `linux/amd64` build host, or a machine that can emulate it. PCR0 is architecture specific, and `build.sh` pins `--platform linux/amd64`.
- The build inputs for the deployment you verify. The deploy pipeline publishes them as `build-inputs.json` next to the EIF and `measurements.json` in the fleet artifacts bucket: the git commit, `PORTAL_ADDRESS`, `L1_CHAIN_ID`, `L2_TOKEN_ADDRESS`, `ROLLUP_VERSION`, and `SOURCE_DATE_EPOCH` (0 unless stated otherwise).

## Procedure

1. Check out the exact commit in a clean tree. Do not build from a working tree with local edits or untracked files; the build context includes two workspace directories wholesale.

   ```bash
   git clone https://github.com/aztec-labs-eng/oxide && cd oxide
   git checkout <gitSha from build-inputs.json>
   git status --porcelain   # must print nothing
   ```

2. Export the portal context from `build-inputs.json` and run the build:

   ```bash
   export PORTAL_ADDRESS=... L1_CHAIN_ID=... L2_TOKEN_ADDRESS=... ROLLUP_VERSION=...
   ./enclave/build.sh
   ```

3. Compare your `enclave/measurements.json` PCR0 with the published one.

## What is pinned, and where

Every input that reaches the measured EIF is pinned in the repo. If any pin fails to resolve (a digest gone from a registry, a snapshot unavailable), the build fails loudly instead of drifting.

| Input | Pin |
| --- | --- |
| Base images (node, rust, amazonlinux) | manifest-list digests in `enclave/Dockerfile` and `enclave/nitro-builder.Dockerfile` |
| Debian packages (all three stages) | dated snapshot.debian.org archives, `DEBIAN_SNAPSHOT` args in `enclave/Dockerfile` |
| nitro-cli (bundles the kernel/init that PCR0 measures) | AL2023 dated `releasever` plus exact package NVRs in `enclave/nitro-builder.Dockerfile` |
| npm packages | checksums in `yarn-project/yarn.lock`; yarn itself by corepack hash in `enclave/Dockerfile` |
| Rust crates and toolchain | `enclave/nsm-attest/Cargo.lock`, `rust-toolchain.toml` |
| Barretenberg CRS files | committed sha256s in `enclave/Dockerfile` |
| BuildKit | digest in `enclave/build.sh` |

## Expected differences

The EIF file itself is not byte identical across builds. nitro-cli stamps a wall-clock `BuildTime` into the EIF's metadata section, which the hypervisor does not measure. Compare PCR0, not the EIF hash. `enclave/test/reproduce.sh` automates a cold double-build and the comparison.
