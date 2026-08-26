# deploy

`./oxide` is the supported deployment entrypoint. Scripts under `build/`, `install/`, and `util/`
are internal helpers.

Environment commands require `--env <e>`. The canonical allow-list and AWS placement live in
`infra/environments.yaml`; the dispatcher validates the selection before invoking a target.

## Commands

| Command                                                                 | Purpose                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| `oxide prerequisites check`                                             | Read-only validation of account prerequisites                 |
| `oxide prerequisites provision`                                         | Additively converge state, OIDC, DNS, and certificate inputs  |
| `oxide state provision`                                                 | Provision the out-of-band, per-account Terraform state bucket |
| `oxide <world\|protocol\|resolver\|relayer> bootstrap [apply\|destroy]` | Manage one group’s bootstrap stacks                           |
| `oxide <world\|protocol\|resolver\|relayer> secrets`                    | Seed one group’s out-of-band secrets or manifest object       |
| `oxide protocol contracts`                                              | Deploy environment-level protocol contracts                   |
| `oxide build`                                                           | Build and record repository artifacts and container images    |
| `oxide env plan\|apply\|publish\|destroy`                             | Coordinate an environment graph and publish its snapshot      |
| `oxide env fund`                                                        | Fund live signer shortfalls on testnets                       |
| `oxide resolver contracts\|apply\|cutover`                              | Manage the resolver layer                                     |
| `oxide relayer seed\|apply`                                             | Seed and deploy a version relayer                             |
| `oxide protocol seed\|deploy\|import\|teardown`                         | Manage one protocol version                                   |

Run `oxide --help` or a command group’s `--help` for flags and subcommands. CI invokes the same
entrypoint.

Image entrypoints validate `GITHUB_PACKAGES_TOKEN` before starting expensive work. The token must be
valid, include `read:packages`, and be SSO-authorized for `aztec-labs-eng`; the preflight never prints
its value.

`oxide protocol teardown` is a version reset: it drains and destroys its runtime, retains the inactive
version's manifest record as deployment history, and retains its host-independent deployment tuple
unless `--complete` is supplied. It refuses the resolver's active version. For the last active version,
`oxide env destroy --version <v>` owns the larger retirement sequence: it withdraws that version from
the public manifest, stops the shared watcher, clears the live marker, performs a complete version
teardown, and then removes the environment-wide layers. Seed inputs, signing keys, and on-chain
contracts remain intentionally.

## Layout

| Path                      | Responsibility                                              |
| ------------------------- | ----------------------------------------------------------- |
| `build/repo.sh`           | Build the monorepo and deployment CLI                       |
| `build/enclave-fleet.sh`  | Stamp the portal-bound enclave, build the EIF + boot bundle |
| `build/push-image.sh`     | Push one pre-built image to ECR under its content tag       |
| `build/remote-build.sh`   | Run the image build on a throwaway EC2 builder over SSM     |
| `build/remote/builder.sh` | The builder-side toolchain bootstrap, build, and push       |
| `build/remote/toolchain.sh` | Shared pinned AMI and recovery-path toolchain installer   |
| `install/service-host.sh` | Stage resolver services over SSM                            |
| `install/relayer-host.sh` | Stage the relayer over SSM                                  |
| `install/remote/`         | Host-side systemd installation                              |
| `util/terraform.sh`       | Run deploy-time Terraform roots non-interactively           |
| `util/terraform-stack.sh` | Plan or apply one bootstrap stack                           |
| `bootstrap.sh`            | Walk a tree’s `deploy.yaml` waves                           |
| `state.sh`                | Provision and harden the out-of-band state bucket           |

Bootstrap trees are directories under `infra/` containing `deploy.yaml`. These manifests define
tree topology: state layout, apply waves, destroy waves, and tree-owned notes. Environment identity,
placement, lifecycle, and public-edge intent come only from `infra/environments.yaml`.

Remote state is account substrate, not a deployment graph node. Run
`oxide state provision --env <e>` once for the account mapping selected by the environment; production
may instead be provisioned by the platform owner.

The cold-checkout configuration resolver uses Go yq v4 when present and otherwise falls back to the
system Ruby YAML parser. Both paths emit JSON and validate it with `jq`.

## Remote builds

`oxide build --remote --env <e>` runs the image build on a throwaway amd64 EC2 instance and pushes
every image to the env's ECR repos under the content tag, so deploys from any machine find them
already present. The instance is requested with plain AWS CLI calls — no runner fleet — shipped the
build over SSM, streamed back through the SSM CloudWatch log group, and terminated on exit (a
shutdown fuse self-terminates a leaked builder). The local host-artifact build stays local. The
remote build also exports the source-only TEE base, so portal-bound enclave stamping imports that
cache and only builds the final environment-specific layers locally.

Every source image exports a maximal BuildKit cache to its existing ECR repository under an
immutable `buildcache-v1-<source-digest>` tag. A builder imports the newest retained cache and never
overwrites it; repositories retain the ten newest cache generations. Partial retries build only
missing application images, while still ensuring the TEE source cache exists.

The builder's instance profile (`oxide-builder-<env>`) is provisioned by the world `pre` root, which
publishes its name at the `shared/builder/instance-profile-name` parameter; setting
`OXIDE_BUILDER_INSTANCE_PROFILE` overrides it. The role allows: the SSM managed-instance core policy,
`ssm:GetParameter` on `/oxide/<env>/builder/*` (the token handoff), ECR push to the `oxide-*-<env>`
repos, and CloudWatch Logs delivery for `/aws/ssm/*`. The caller needs
`ec2:RunInstances`/`TerminateInstances`, `iam:PassRole` on that role, the token parameter put/delete,
read-only discovery of every target ECR repo, and read on the SSM log group. Each concurrent build
uses a distinct token parameter. Instance type, AMI, disk, spot, and timeout are tunable through
`OXIDE_BUILDER_*` variables (see `build/remote-build.sh`).

Publish the regional builder image out of band with `oxide builder publish-ami --env <e>`. The
environment selects only the account and region; Terraform state lives at the account-level
`oxide-substrate/remote-builder.tfstate` key. The command validates the image before advancing
`/oxide/substrate/remote-builder/ami-id`, retains prior AMIs, and is unreachable from environment
destroy. Remote builds prefer that parameter, accept `OXIDE_BUILDER_AMI` as an explicit override,
and retain stock Ubuntu plus the same pinned installer as a logged recovery path.

`oxide builder publish-tee-host-ami --env <e>` similarly publishes the private regional Nitro-host
AMI at `/oxide/substrate/tee-host/ami-id`. Protocol bootstrap validates and records that approved
AMI but never bakes or owns it. Ephemeral teardown removes only the environment pointer; it cannot
deregister shared AMIs or destroy their pipeline. See the
[account substrate AMI guide](../infra/substrate/README.md) for ownership, update, and rollback.

## Terraform runners

`util/terraform.sh` plans and applies a deploy-time root in one non-interactive call. It accepts a
generated tfvars file and emits `terraform output -json`.

`util/terraform-stack.sh` saves a bootstrap plan for review before apply or destroy. It reads
committed inputs from the tree manifest and enforces protected-stack and ephemeral-environment gates.
Its `reconcile-destroy` action accepts only allow-listed ephemeral destroy-safety updates from a
saved plan; creates, deletes, replacements, unrelated fields, and unknown target values are rejected.
`env destroy` validates all affected states before applying any reconciliation plan.

## Configuration

`config/pricing.testnet.json` and `config/pricing.prod.json` configure withdrawal subsidies. Test
environments default to the testnet file; production requires an explicit pricing file.
