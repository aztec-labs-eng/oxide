# Upgrade an environment

`deploy/staging-upgrade` and `deploy/prod-upgrade` run `deploy/rollout.mjs` for one environment. The runner reads `deployments/<env>.json`, applies the generation part of the bootstrap, writes the generation handles into a resolved copy of the file, and then runs the phases converge, approve-pcr0, publish, cutover and fund through `deploy/deploy`, one saved plan at a time.

## Run

```sh
deploy/build.sh
deploy/staging-upgrade --dry-run
deploy/staging-upgrade --execute
```

Options: `--file <desired file>`, `--profile <aws profile>` (default `oxide-<env>`), `--yes` (no pause).

The runner prints each plan and waits for `y` before it applies it. A run without a terminal needs `--yes`.

## Requirements

- An SSO session for the profile. The bootstrap step creates IAM resources, so the session needs the administrator role.
- `runtime_generations` in `infra/bootstrap/deployment-envs/<env>.tfvars` includes the generation the desired file names.
- The deployer, the registrar and the resolver record owner hold ETH.

## Evidence and resume

Plans, logs and the resolved desired file are under `.deploy-plans/<env>/`. A stopped run resumes its pending plan on the next `--execute`. A changed desired file needs a new session: inspect the pending plan, then delete `.deploy-plans/<env>/upgrade-session.json`.

## L1 observer

The rollout does not deploy the L1 observer. Run `deploy/observer --env <env>` after the first rollout of a new deployment env, after a change to the observer sources, and after a rollout that changes the manifest schema or the portal or registry events. See [`../infra/observer/README.md`](../infra/observer/README.md).
