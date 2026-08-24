# deploy

`./oxide` is the supported deployment entrypoint. Scripts under `build/`, `install/`, and `util/`
are internal helpers.

Every command requires `--env <dev|staging|prod>`. The dispatcher exports the equivalent
environment for shell targets and configures the AWS region for TypeScript targets.

## Commands

| Command                                                                 | Purpose                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| `oxide state provision`                                                 | Provision the out-of-band, per-account Terraform state bucket |
| `oxide <world\|protocol\|resolver\|relayer> bootstrap [apply\|destroy]` | Manage one group’s bootstrap stacks                           |
| `oxide <world\|protocol\|resolver\|relayer> secrets`                    | Seed one group’s out-of-band secrets or manifest object       |
| `oxide protocol contracts`                                              | Deploy environment-level protocol contracts                   |
| `oxide build`                                                           | Build and record repository artifacts                         |
| `oxide env plan\|apply\|destroy`                                        | Coordinate an environment graph                               |
| `oxide env fund`                                                        | Fund live signer shortfalls on testnets                       |
| `oxide resolver contracts\|apply\|cutover`                              | Manage the resolver layer                                     |
| `oxide relayer seed\|apply`                                             | Seed and deploy a version relayer                             |
| `oxide protocol seed\|deploy\|import\|teardown`                         | Manage one protocol version                                   |

Run `oxide --help` or a command group’s `--help` for flags and subcommands. CI invokes the same
entrypoint.

## Layout

| Path                      | Responsibility                                              |
| ------------------------- | ----------------------------------------------------------- |
| `build/repo.sh`           | Build the monorepo and deployment CLI                       |
| `build/enclave-fleet.sh`  | Build fleet images, EIF, boot bundle, router, and registrar |
| `build/service-images.sh` | Build resolver and account-service images                   |
| `build/relayer-image.sh`  | Build the relayer image                                     |
| `install/service-host.sh` | Stage resolver services over SSM                            |
| `install/relayer-host.sh` | Stage the relayer over SSM                                  |
| `install/remote/`         | Host-side systemd installation                              |
| `util/terraform.sh`       | Run deploy-time Terraform roots non-interactively           |
| `util/terraform-stack.sh` | Plan or apply one bootstrap stack                           |
| `bootstrap.sh`            | Walk a tree’s `deploy.yaml` waves                           |
| `state.sh`                | Provision and harden the out-of-band state bucket           |

Bootstrap trees are directories under `infra/` containing `deploy.yaml`. The manifest defines
environments, AWS placement, state layout, apply waves, and destroy waves.

Remote state is account substrate, not a deployment graph node. Run
`oxide state provision --env <e>` once for the account mapping selected by the environment; production
may instead be provisioned by the platform owner.

Reading the manifest from shell requires Go yq v4 (mikefarah — `brew install yq`; python-yq is not
compatible). Ubuntu CI runners ship it; the scripts check the flavor and fail early without it.

## Terraform runners

`util/terraform.sh` plans and applies a deploy-time root in one non-interactive call. It accepts a
generated tfvars file and emits `terraform output -json`.

`util/terraform-stack.sh` saves a bootstrap plan for review before apply or destroy. It reads
committed inputs from the tree manifest and enforces protected-stack and ephemeral-environment gates.

## Configuration

`config/pricing.testnet.json` and `config/pricing.prod.json` configure withdrawal subsidies. Test
environments default to the testnet file; production requires an explicit pricing file.
