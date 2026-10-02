# Runner plan for remote deployments

Gantry request: <https://github.com/aztec-labs-eng/aztec-gantry/issues/5>.

The `deploy-oxide` coordinator calls the unit workflows below. The
`gantry-oxide-builder` class is available to this repository. Its
[smoke run (attempt 2)](https://github.com/aztec-labs-eng/poc/actions/runs/37002434389/attempts/2)
passed on 2026-10-02, including two matching tiny EIF builds. The local 007 and
008 rehearsals used separate EC2 builders for TEE and
Ubuntu image work. Both successful 008 builders were `m7i.2xlarge` (8 vCPU,
32 GiB) with encrypted 160 GiB gp3 root volumes. That is a proven starting
size, not a measured minimum. The coordinator has not yet run in GitHub Actions.

## One Ubuntu class and a new TEE baseline

Request one Oxide On-Demand class: ephemeral Ubuntu 24.04 x86_64, at least
8 vCPU and 32 GiB RAM, encrypted 160 GiB disk, rootful Docker, and a unique,
strictly matched label. Ubuntu is needed for the Aztec 5.2.0 image preparation
toolchain: its bundled Foundry needs a newer glibc than AL2023's 2.34. The
8 vCPU floor is checked by `tee_release_prepare.sh`; 160 GiB is the successful
rehearsal configuration, not a measured minimum.

For `tee-release`, the same class provides rootful Docker/buildx, Nitro CLI
and its image blobs at `/usr/share/nitro_enclaves/blobs`. Gantry should publish
an immutable AMI/version and the installed Docker, buildx, Nitro CLI and blob
hash. The workflow selects BuildKit 0.32.2 and checks Docker 29.8.2, buildx
v0.36.1, Nitro CLI 1.5.0 and blob hash
`9f2473748e0c953194d30d7a2708887875ac58ba1918406353b405909485772e`.
The old AL2023 versions and blob
hash are a historical baseline, not required values for the new class. The
image jobs have no Docker 29 requirement. The class also needs `git`, `bash`,
`jq`, `curl`, GNU coreutils, and AWS CLI.

Docker 25 versus 29 was not a class requirement: they were the versions installed
on the two rehearsal hosts. Gantry can select a supported version and pin its
Engine, buildx, BuildKit and image-store configuration in the AMI. Docker 29
uses the containerd image store by default on fresh installs. Our ECR
publishers used to assume the classic store. They now record BuildKit's image
config digest and compare it with ECR's image manifest config digest, while
checking the local image ID separately. We should also record the store mode in
the builder evidence, verify `nitro-cli build-enclave` against the selected
Docker stack, and rebaseline PCR0 for the new release.

The two rehearsal builders differed in software, not machine size: TEE ran
AL2023 with Docker 25 and Nitro CLI, while relayer/resolver ran Ubuntu 24.04
with Docker 29 and Aztec 5.2.0. AWS says `nitro-cli build-enclave` can run on
any Linux environment, including outside AWS. Thus the runner does not need
Nitro-enabled EC2 hardware just to build an EIF. No existing deployment needs
to retain the AL2023 PCR. A different measurement on Ubuntu is acceptable:
build twice with identical inputs on the new class, require matching Docker
image ID and PCR0/1/2 within that release, then review and approve the new PCR0
before deploying it. A separate TEE class is needed only if the required
build tools cannot run together on Ubuntu or repeat builds disagree.

Gantry's current general x64 and Aztec classes use 100 GiB disks; its Aztec
AMI is pinned for another project. The Oxide label should be available to
`aztec-labs-eng/poc` and support GitHub OIDC. Prefer `eu-west-2`, where the
deployment ECR and S3 buckets live; Gantry currently defaults to `us-east-2`,
so regional support and cross-region costs need an explicit decision. Keep
repository deployment credentials out of the AMI and instance role.

Use On-Demand while image building and live deployment remain in the same job.
Gantry's Spot retry covers failures before a job starts but does not resume an
interrupted deployment. Revisit Spot for a separated, retryable build job.

## What the workflow sets up

We own checkout of the selected SHA, Node 24 and Corepack/Yarn installation,
Foundry 1.7.1, Aztec 5.2.0, Terraform, repository dependencies, AWS OIDC role
assumption, environment settings and secrets, and per-job build commands.
The TEE workflow must continue checking its Docker, BuildKit, Nitro CLI, and
blob pins before publication and comparing two independent EIF builds. We own
the pinned BuildKit builder selection in a setup step and update the checked
versions when adopting the new AMI. The resulting builder identity and PCRs
are recorded in the release evidence.

Our image publication code compares BuildKit's config digest with ECR's
manifest config digest under Docker's containerd image store. The local image
ID is still checked against the build receipt, but can be a manifest digest on
this store. No `containerd-snapshotter=false` setting is required.

## Job routing

| Workflow or coordinator jobs | Runner decision | Reason |
| --- | --- | --- |
| `tee-release` | `gantry-oxide-builder` | Two native Docker-to-EIF builds, pinned Nitro components, at least 8 CPUs. |
| `tee-services` | `gantry-oxide-builder` | Builds and pushes two Docker images; Nitro is not used. |
| `relayer-deploy` | `gantry-oxide-builder` for now | Compiles Noir, builds/smokes/pushes Docker, then deploys infrastructure. Split the image phase so later deployment can use GitHub hosted Ubuntu. |
| `name-stack-deploy`, stage `provision` | `gantry-oxide-builder` for now | Builds/smokes/pushes resolver Docker image in the same job as infrastructure and contracts. Split that phase later. |
| `tee-pcr0-approval`, `tee-infra` | Standard GitHub hosted `ubuntu-24.04` | They use AWS CLI, Node, Foundry or Terraform but neither Nitro nor Docker image builds. Current self-hosted labels are placeholders. Preserve environment approval and OIDC gates. |
| `relayer-activate`, `deployment-compose`, `deployment-manifest-publish` | Standard GitHub hosted `ubuntu-24.04` | No Docker image build or Nitro requirement. |
| `deploy-oxide` preflight, entry review and report | Standard GitHub hosted `ubuntu-24.04` | Lightweight validation, gate and reporting. |
| `core-contract-deploy`, `ensure-channel`, `name-stack-deploy` stages `plan`, `bootstrap`, `activate`, `verify` | Try standard GitHub hosted `ubuntu-24.04`; retain a capacity gate | No Docker image build or Nitro. `core`, `channel`, and `plan` still compile Aztec/Noir and may exceed the private repo standard runner's 2 vCPU, 8 GiB RAM or 14 GiB disk. Measure on the first CI run and move only jobs that fail capacity to a larger runner. |

GitHub-hosted jobs can use the existing OIDC deployment role for AWS API calls;
they do not need to run inside the deployment VPC unless a workflow starts
calling private endpoints directly. Validate AWS role trust, public RPC/API
reachability, and the GitHub environment review gates in the first CI run.

## First acceptance run

1. The runner smoke verified CPU, memory, disk, Docker/buildx/BuildKit,
   Nitro/blob hash and repeatable tiny EIF conversion. AWS OIDC and ECR/S3
   reachability remain to be checked in a deployment job.
2. Build the same committed TEE source twice on the new class. Require matching builder identity, Docker
   image ID and PCR0/1/2 within that release. Review the new PCR0 and approve
   it before any deployment uses it; no AL2023 comparison is required.
3. The builder jobs above use the new label. Keep the source checkout and
   release pin checks in the workflow. Build, smoke and push each
   service/relayer/resolver image on the same class.
4. Run the GitHub-hosted jobs with resource logging (`nproc`, `free -h`,
   `df -h`) and revisit the provisional heavy non-image jobs if necessary.

Gantry class details: <https://github.com/aztec-labs-eng/aztec-gantry/blob/main/README.md>
and <https://github.com/aztec-labs-eng/aztec-gantry/blob/main/docs/onboarding.md>.
GitHub's private-repo Ubuntu runner specification: <https://docs.github.com/en/actions/reference/runners/github-hosted-runners>.
