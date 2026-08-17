# relayer

Two roots. [`bootstrap/`](bootstrap/README.md) is the relayer's account bootstrap, per env: its CMK,
its image repository, its deploy role and its host substrate. This root is the other half: one
instance per `(env, version)`, applied by `oxide relayer stage`, which then stages the image and env
onto it over SSM.

The relayer is a deployable in its own right, not a service inside the resolver: its own image, its
own signing key, and a lifetime nothing else shares.

## Why it is not part of `infra/oxide/version`

The host's *lifetime* is a version's, which is `infra/oxide/version`'s state boundary — but its *owner* is
the resolver unit, and `infra/oxide/version` is the protocol unit's root, applied under the
`oxide-deploy` role by `oxide version deploy`. Keeping the instance there meant a protocol deploy
created an resolver host on every environment whose profile runs a relayer, and read a
unit-3 profile flag (`requiresRelayer`) to decide. Ownership wins: the root that creates the host is
the root the unit that owns it applies.

It is not part of `infra/resolver/services` either — that root is environment-scoped, and a relayer is
per-version so two versions' relayers can run side by side through a migration.

## What it creates

- **One `aws_instance`** from the bootstrap's shared relayer launch template, tagged
  `Name=oxide-relayer-<env>-<version>-host`. Egress-only: no EIP, no inbound ports.

That is the whole root. Everything the instance needs — AMI, instance profile, security group, root
volume encryption — is baked into the launch template `bootstrap/` owns.

## What it does NOT manage

- **What runs on the host.** `deploy/build/relayer-image.sh` pushes the image and
  `deploy/install/relayer-host.sh` writes `/etc/default/oxide-relayer` + the systemd unit over SSM.
  Terraform owns the instance, the deploy owns what runs on it.
- **The relayer key.** Seeded per version by `oxide relayer seed --relayer-key`, funded by hand, and
  published as `relayerAddress` in the env manifest entry. It survives teardown, so a redeploy reuses
  the same funded signer.
- **The launch template.** `bootstrap/`, on the account's cadence.

## Inputs

| Input | Source |
| --- | --- |
| `env_name` | the deploy's `--env` |
| `version_name` | the deploy's `--version` |

Nothing else. The launch template id is read from `/oxide/<env>/relayer/host/launch-template-id`,
and the account and region from [`envs.json`](envs.json) — the relayer's own file, today a replica of
the protocol's. No input is a secret.

## The launch-template `ignore_changes`

Replacement drops the relayer's SQLite store and its in-flight leases, so a bootstrap apply that
bumps the shared template must not cascade into a running relayer. Rebuilding is a deliberate
`terraform apply -replace`.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-relayer/<env>/versions/<version>/terraform.tfstate`,
locked with S3 conditional writes (`use_lockfile`). The version is in the key because the lifetime is
the version's; the prefix is the relayer's because the owner is. One prefix for the whole deployable
is what lets the relayer deploy role's S3 grant be a single line. `oxide version teardown` still
destroys this root along with the version's own.

## Teardown

`oxide version teardown` destroys this root before it sweeps stray hosts by name tag. The host's
SQLite state dies with it, which is the contract the version teardown always had.
