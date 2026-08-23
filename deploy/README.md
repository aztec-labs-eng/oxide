# deploy

One command, `oxide`, and the things it runs. Nothing under `build/`, `install/`, `util/` or
`config/` is meant to be run by hand — each is invoked by an orchestrator, usually from TypeScript,
which is why the caller is named here.

## oxide

`deploy/oxide` is the only entrypoint, symlinked at the repo root as `./oxide`. It is bash, not
TypeScript, because `oxide bootstrap` creates the state bucket on an empty AWS account before any
build exists. `oxide --help` prints the ordered chain; `oxide resolver --help`, `oxide relayer --help`
and `oxide version --help` print their groups.

Two kinds of target sit behind it, and the split is one rule: **bash where it has to run before a
build exists and drive a foreign toolchain; TypeScript everywhere a deploy decision is made.**

| Command | Runs | Kind |
| --- | --- | --- |
| `oxide bootstrap [apply\|destroy]` | `bootstrap.sh` | bash — Terraform, before any build |
| `oxide secrets` | `secrets.sh` | bash — `aws secretsmanager`, before any build |
| `oxide contracts` | `contracts.sh` | bash — `forge`, before any build |
| `oxide resolver seed` | `resolver_cli.js seed` | TS |
| `oxide resolver contracts` | `resolver_contracts_cli.js` | TS |
| `oxide resolver apply` | `resolver_cli.js apply` | TS |
| `oxide resolver cutover` | `resolver_cli.js cutover` | TS |
| `oxide relayer apply \| seed` | `relayer_cli.js apply \| seed` | TS |
| `oxide version deploy` | `version_cli.js` | TS |
| `oxide version seed \| import \| teardown` | `version_cli.js seed \| import \| teardown` | TS |
| `oxide env fund` | `env_cli.js fund` | TS |

Every command takes `--env <dev|staging|prod>`, and the dispatcher re-emits it as whichever form the
target wants: the three bash scripts read it from `ENV_NAME`, the orchestrators take the flag.
Passing it is mandatory, so nothing can silently target `dev` through its own default.

The TypeScript orchestrators are `exec`'d directly from `oxide`, which also sets the AWS region the
SDK reads and runs `build/repo.sh` once if the CLI is not compiled yet. There are no per-command
shims: four of them existed, were byte-identical apart from a filename, and folded into `exec_cli`.

**CI runs `oxide` too** — `deploy.yml`'s deploy step is `./oxide version deploy`, deliberately the
same string a laptop types.

## What each does

In the order an empty AWS account reaches a live version.

| Command | Runs | Creds | What it leaves behind |
| --- | --- | --- | --- |
| `oxide bootstrap` | once per account, per tree | admin | the state bucket, then every Terraform root in the tree `--tree` names, in dependency waves |
| `oxide secrets` | once per account | admin | the out-of-band secrets a human must supply, plus the manifest object |
| `oxide contracts` | once per account | admin | `/oxide/<env>/l1/*` — token, CertManager, NitroValidator, price feed |
| `oxide env fund` | before deploy consumers, safe to rerun | admin + testnet funder | every role-specific ETH and live fee-asset shortfall |
| `oxide resolver contracts` | once per env | admin | `/oxide/<env>/resolver/*` — AccountRegistry + SIPAFactory, resolver verifier, DepositFeeStore |
| `oxide version deploy` | per release | `oxide-deploy` | a deployed, smoke-tested, published version that nothing points at yet |
| `oxide env uniswap-pool` | once per token/fee-asset pair | `oxide-deploy` | the testnet FPC route's full-range Uniswap v4 liquidity position |
| `oxide resolver apply \| cutover` | once per env, then per release | admin | the resolver, ENS, account-service — and `cutover`, which is the go-live |
| `oxide relayer seed \| stage` | per release, on envs that run one | admin | the version's relayer host, seeded and started |

Every deploy decision, all SSM state and all idempotency live in
`yarn-project/scripts/src/deploy/`.

## What depends on what

The table is a list; this is the graph. Only the arrows are ordering — anything unconnected can run
in either order or at the same time.

```text
bootstrap  (shared state bucket, then protocol, resolver and relayer trees in parallel;
            two documented late timing dependencies fail closed if their critical paths change)
   |
secrets + resolver/version/relayer seed
   |
env fund --version v  (one plan and one funder key; manual graph boundary)
   |
   +-- contracts ----------------+
          +-- resolver contracts +      `resolver contracts` reads chainId,
                                  |      l1RpcUrl, its deployer and the domain owner
                             |
        +--------------------+--------------------+
        |                                         |
                  version deploy            resolver apply
        |          needs BOTH contract steps:  needs `contracts` (the portal token,
        |          the L1 core AND the         at services) and `resolver contracts`.
        |          AccountRegistry             Takes NOTHING from a version.
        |                                         |
   env uniswap-pool  (testnets: one pool per token/fee-asset pair; redeploys no-op)
        |                                         |
        +--------------------+--------------------+
                             |
                    resolver cutover --version v    <- the go-live
                    relayer seed -> relayer apply --version v   (requiresRelayer envs only)
```

Three things worth stating outright:

- **`resolver contracts` must precede `version deploy`.** `steps/portal_contracts.ts` reads the `AccountRegistry`
  because `Pool` binds to it. That is the one hard edge between the layers' contract deploys.
- **`oxide resolver apply` runs once, before the first `cutover`,** and takes nothing
  from a version. It is also the only safe way to ship new service code: re-running it on a live env
  restages the watcher against `/oxide/<env>/resolver/live-version` rather than stopping it.
- **Funding is one environment inventory.** `oxide env fund --plan` resolves both deployers, the registrar,
  record owner, version relayer, and the local bundler when selected. It derives the live fee asset and converges
  only threshold/inventory shortfalls from one testnet funder; production apply is refused. The
  ENS name has to be owned by the *resolver's* deployer, because `ens` calls `setResolver` as it —
  free on an env built from scratch, a one-time transfer on a live one.
- **The testnet Uniswap pool costs gas and fee-asset liquidity once.** The deployer sends no ETH value, but
  pays gas for initialization, approvals and the position mint. By default 500 whole tokens of each side are
  committed to a full-range position NFT owned by the deployer. A version redeploy with the same pair is a no-op.

## build/ — produces artifacts, touches no host

Each emits its result (a tag, an image URI, a PCR0) and mutates only ECR or S3. Nothing is running
when they finish.

| Script | Called by | Produces |
| --- | --- | --- |
| `build/repo.sh` | `oxide build`, and `oxide` itself on cold start | submodules → yarn → noir → forge → ABI codegen → tsc. `oxide build` records the digest it produced; a deploy checks that digest rather than rebuilding |
| `build/enclave-fleet.sh` | `version deploy`'s `enclave-fleet` step (`steps/enclave_fleet.ts`) | the oxide-tee image, the EIF assembled by nitro-cli with PCR0 measured locally, the boot bundle, and the proxy/router/registrar images |
| `build/service-images.sh` | `resolver apply`'s `services` only (`lib/resolver_services_stack.ts`) | the resolver and account service images, pushed. Split from the install half because Terraform needs the image URI before it can converge the gateway. Not run by a cutover: the tag is (env, commit), so a cutover would either change nothing or swap the image under a go-live |
| `build/relayer-image.sh` | `relayer apply` (`steps/relayer.ts`) | the relayer image, pushed. Tagged (env, version, commit) rather than (env, commit): two versions' relayers run side by side during a migration |

## install/ — puts things onto a host that already exists

These build nothing. They write config and systemd units onto a running instance over SSM.

| Script | Called by | Does |
| --- | --- | --- |
| `install/service-host.sh` | `resolver apply`'s `services` and every `cutover` (`lib/stage_services.ts`) | writes account-service and the resolver watcher's env files + units onto the env's service host. The watcher is installed disabled until the first cutover supplies its version config; after that `services` restages it against `/oxide/<env>/resolver/live-version`, and a cutover restages only the watcher |
| `install/relayer-host.sh` | `relayer apply` (`steps/relayer.ts`) | writes `/etc/default/oxide-relayer` + the unit onto the host `infra/relayer` created and the step passed it, from the image `build/relayer-image.sh` pushed |
| `install/remote/host-setup.sh` | shipped to a host and run there over SSM by `util/lib.sh` | the host-side half: materialises the unit, decodes the env body, restarts the service |
| `install/remote/*.service` | shipped alongside it | the systemd units each service runs under |

## util/ — shared machinery

| Script | Called by | Does |
| --- | --- | --- |
| `util/lib.sh` | sourced by the builders, the installers and `util/terraform.sh` | `log` / `die`, ECR build-and-push, the wait for a host's user-data, and the SSM send-command that ships `install/remote/` to a host |
| `util/terraform.sh` | `terraform.ts`, for the `version`, `relayer` and `resolver/services` roots | one Terraform root per call, with the state key and account guard |
| `util/terraform-stack.sh` | `bootstrap.sh`, once per stack per wave | one bootstrap root per call, in whichever tree `OXIDE_TREE` names |

Neither script enumerates the trees. A tree is a directory under `infra/` whose `bootstrap/` carries
a `waves.json`: the apply and destroy orders, the state-key prefix, whether the bootstrap is one flat
root or a `stacks/` tree, and which stack (if any) owns an EC2 key pair. `bootstrap.sh` walks the
waves; `terraform-stack.sh` takes its whitelist from the same file, and refuses to destroy any root
the tree applies and never destroys — which is how `30-keys` is protected, rather than by name.

### Why two Terraform runners

They look like duplicates and are not. The deploy runner plans and applies in one call, takes its
inputs as a generated tfvars file because they carry secrets, and returns `terraform output -json` on
stdout as its contract with the TS orchestrator — it can never stop to ask a question, because it
runs unattended. The bootstrap runner is the opposite on all four: plan and apply are separate calls
with a saved plan file between them so a human reviews it, inputs are the committed per-env tfvars,
apply and destroy demand a typed confirmation, and it carries the hand-applied side effects — the
account guard, the EC2 key pair, the `ephemeral` gate, the `30-keys` destroy refusal.

What they genuinely share is the envs.json lookup and the S3 backend arguments, about fifteen lines.
One runner with two modes would branch on the mode in nearly every step and come out larger, so this
stays two scripts.

## config/

`config/pricing.testnet.json` and `config/pricing.prod.json` are the withdrawal subsidy manager's fee
schedule — decimal-wei fields passed to `version deploy`'s `portal-contracts` step as `--pricing-config`. Test
environments fall back to the committed testnet file; prod requires the flag, because the forge
script's env defaults are all-zero and would deploy a manager that can never pay a subsidy
(`steps/portal_contracts.ts`, `steps/config.ts`).
