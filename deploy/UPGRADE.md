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

## New label

A new label needs its own relayer key and L2 account secrets. Create them before you add the label to `deployments/<env>.json`:

```sh
deploy/deploy seed-label --env staging --label v12
```

The command reads the region and the account from `deployments/<env>.json` and refuses credentials for another account. It creates each missing secret as a SecureString under `/oxide/<env>/versions/<label>/` and never overwrites one that exists. It prints the `relayer`, `operator` and `resolver` references to put in the label. Fund the relayer address on L1.

## Smoke test

After the publish phase, check a label end to end:

```sh
deploy/deploy smoke --env staging --label v12
```

The command reads the contracts and the enclave URL of the label from its published manifest entry. It checks the enclave health endpoint, deposits on L1 to the L2 operator account of the label, and spends the deposit with a TEE-signed transfer. The transfer succeeds only if the live enclave holds the key that the portal registered. The command sends L1 and L2 transactions and can wait 30 minutes for the L1 to L2 message. On dev and staging it mints the deposit on the test token. On prod, the deployer must hold the deposit amount. To check one host, add `--tee-url http://<host-ip>:8080/rpc`.

## Roll out only the relayer

The relayer service of a label depends only on its image, so you can roll out a relayer release without the rest of the label.

1. In `deployments/<env>.json`, set `labels.<label>.relayer.image` to `{"kind": "pinned", "uri": "docker.io/azteclabs/oxide-relayer@sha256:<digest>"}`. The GitHub release of the relayer shows the digest. Merge this change through a pull request.
2. Plan and publish only the relayer service:

```sh
deploy/deploy plan --env <env> --profile <aws profile> --operation publish \
  --target labels/<label>/services/relayer --out relayer.plan.json
deploy/deploy publish --env <env> --profile <aws profile> --plan relayer.plan.json
```

The plan selects only the AWS bootstrap read, the pinned image, and the relayer service. The relayer host pulls the image from Docker Hub. The publish stops if the label has no relayer host or if the published manifest does not list the label's portal.

## Limits

- The deploy creates the NameRegistry with `domainOwner` set to `registrationOwner`. To change the domain owner, deploy a new environment generation.
- The deploy does not retire a version.

## Evidence and resume

Plans, logs and the resolved desired file are under `.deploy-plans/<env>/`. A stopped run resumes its pending plan on the next `--execute`. A changed desired file needs a new session: inspect the pending plan, then delete `.deploy-plans/<env>/upgrade-session.json`.

## L1 observer

The rollout does not deploy the L1 observer. Run `deploy/observer --env <env>` after the first rollout of a new deployment env, after a change to the observer sources, and after a rollout that changes the manifest schema or the portal or registry events. See [`../infra/observer/README.md`](../infra/observer/README.md).
