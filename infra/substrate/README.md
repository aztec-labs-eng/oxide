# Account substrate AMIs

This directory contains durable, account-level Terraform roots for AMIs shared by every Oxide
environment lifecycle in one AWS account and region. They are roots, not reusable modules: each owns
an EC2 Image Builder pipeline and has an independent remote-state object. Environment teardown cannot
reach these states, pipelines, approved AMI pointers, or retained prior AMIs.

## Roots and consumers

| Root | Produces | Consumer |
| --- | --- | --- |
| `remote-builder` | Credential-free build-worker AMI | `deploy/build/remote-build.sh` launches a temporary builder |
| `tee-host` | Credential-free Nitro runtime-host AMI | Protocol version launch templates create TEE fleet hosts |

The remote-builder AMI contains the expensive build toolchain, but no checkout, credentials, container
images, or build results. A remote build still fetches its exact source commit, imports BuildKit caches
from ECR, pushes content-addressed images, and terminates its temporary instance.

The TEE-host AMI contains Nitro Enclaves, Docker, Node, and host runtime dependencies. It is not an EIF,
enclave application image, fleet, or running instance. Version Terraform launches ephemeral Nitro hosts
from this durable base AMI.

## State and publication

Both roots share the account's hardened state bucket and use separate objects:

```text
oxide-substrate/remote-builder.tfstate
oxide-substrate/tee-host.tfstate
```

Do not run `terraform apply` alone when publishing. Terraform converges the pipeline, but the wrapper
also starts a bake, waits for Image Builder validation, checks the resulting EC2 AMI, and only then
advances the approved SSM pointer and matching provenance pointer:

```text
/oxide/substrate/remote-builder/ami-id
/oxide/substrate/remote-builder/image-build-arn
/oxide/substrate/tee-host/ami-id
/oxide/substrate/tee-host/image-build-arn
```

Publish from an environment selecting the target account and region:

```bash
./oxide builder publish-ami --env staging
./oxide builder publish-tee-host-ami --env staging
./oxide prerequisites check --env staging --json
```

The environment is placement only; it does not own these resources. Prior AMIs remain available for
rollback. A publisher failure never advances either SSM pointer.

## Consumer handoff

Remote builds read the account-level remote-builder pointer directly. Missing pointers retain a logged
stock-Ubuntu recovery path, but the canonical prerequisite gate requires the approved AMI.

Protocol bootstrap stack `20-tee-ami` reads the account-level TEE-host pointer, verifies the AMI is
owned locally and available, then copies its identifier into `/oxide/<env>/shared/tee-host/ami`. The
per-version launch template reads that environment-scoped parameter. No consumer reads another root's
Terraform state.

## Updating the remote-builder toolchain

`deploy/build/remote/toolchain.sh` is the single source of truth for remote-builder dependencies and
versions. Update version and checksum pairs there. The same idempotent installer serves both the baked
AMI and stock-Ubuntu recovery, preventing the two paths from drifting.

The Terraform root embeds the complete installer and includes its digest, the parent Ubuntu AMI, and
`bake_revision` in the immutable Image Builder component version. Any installer or parent-image change
therefore creates a new recipe automatically. Increment `bake_revision` only to force a clean rebake
when those inputs remain byte-for-byte unchanged.

After editing the installer:

1. Run its shell checks and relevant build tests.
2. Publish with `./oxide builder publish-ami --env <env>`.
3. Wait for the publisher to validate and advance both SSM pointers.
4. Run `./oxide prerequisites check --env <env> --json`.
5. Run a remote build and confirm it reports the published AMI.

## Updating the TEE-host runtime

The TEE-host package list, Node version, checksum, validation commands, and `bake_revision` live in
`infra/substrate/tee-host/main.tf`. Component content determines the immutable recipe version. Change
the package or Node inputs normally; increment `bake_revision` only for an otherwise identical forced
rebake. Publish with `./oxide builder publish-tee-host-ami --env <env>` and re-run prerequisites.

Changing either root never updates a live environment automatically. The TEE-host pointer is copied
during protocol bootstrap, and existing launch templates keep their recorded AMI until their version
root is deliberately reapplied or replaced. Remote builds select the current builder pointer at launch.
