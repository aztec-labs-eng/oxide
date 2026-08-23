# relayer bootstrap

The relayer's account bootstrap: its CMK, its image repository, its deploy role, its host substrate, and the handles it publishes. One flat Terraform root, per env.

The relayer is a deployable in its own right. It has its own image, its own signing key, and a lifetime nothing else shares — two versions' relayers run side by side through a migration. It is not a service inside the resolver, and the substrate here says so.

## Why one flat root

The other two trees are carved into stacks for two reasons, and neither holds here.

The first is lock contention. `20-data` is its own state because RDS and ElastiCache block for many minutes on creation, and `20-tee-ami` because Image Builder does; a stack that slow must not hold a lock over everything else. Nothing here is slow — a CMK, an ECR repository, an IAM role, an instance profile, a security group and a launch template all create in seconds.

The second is cross-root references. A separate access root exists because its grants name resources an earlier wave created, and it can only reach them through SSM handles. In one root the launch-template ARN and the host-role ARN are direct references in one graph, so the relayer carries its own grants and needs no access wave at all.

Do not carve this to match the other trees.

## What is here

- **The CMK**, `alias/oxide-relayer-<env>`. It encrypts the image repository and the hosts' root volumes.
- **The ECR repository**, `oxide-relayer`. It came out of the resolver's `00-core`, where it sat until the relayer had a tree of its own.
- **The host substrate** — launch template, security group, host IAM role and instance profile. It came out of the protocol's `20-platform`.
- **The deploy role**, `oxide-relayer-deploy`, with its own permissions boundary and its grants written in this root.

## No VPC, and no SSH

The host stays in the account's **default VPC**. It is egress-only: no inbound port, no EIP, no load balancer. `modules/vpc` always builds a NAT gateway, so a VPC of its own would mean a NAT for one small instance, or a NAT-less variant of the module. The default VPC is the account's, not the protocol's, and a host with no inbound has no meaningful co-location risk.

This is also why the relayer is still a valid producer for the protocol's OTel collector, which runs in that same default VPC. The service host lost that when it moved into the resolver VPC; the relayer keeps it.

There is **no key pair and no port 22**. The host role carries `AmazonSSMManagedInstanceCore`, so Session Manager works and SSH is redundant. Dropping it removes an internet-facing port and a third operator key.

## What the deploy role can do

`oxide-relayer-deploy` is granted on what the relayer owns: its image repository and CMK, its own Terraform state prefix, `ec2:RunInstances` from its launch template with `iam:PassRole` scoped to its host role, SSM Run Command against instances tagged `oxide:tier = relayer-host`, and everything under `/oxide/<env>/relayer/*`.

Its protocol inputs are granted as reads and named one at a time — the version's subsidy managers, operation executor, Aztec node URL, portal and start checkpoint, plus the L1 chain id, the env-manifest URL, and the `l1-rpc-url` secret. Deliberately not a `/oxide/<env>/versions/*` wildcard: that space also holds the L2 account secrets and the fee-juice claim secrets, and the relayer has no business with either.

`prover-node-url` is this tree's own slot, not a protocol input. It sat at `oxide/<env>/prover-node-url` while its only reader was here, which had the protocol declaring it and granting two roles that never read it; the slot, its CMK and its one grant are now all in this tree. `oxide secrets --tree relayer` seeds it.

## Published handles

Everything under `/oxide/<env>/relayer/*`:

| Parameter | Read by |
| --- | --- |
| `relayer/ecr/oxide-relayer-uri` | the relayer deploy step, to push and pull the image |
| `relayer/kms-key-arn`, `relayer/kms-alias` | operators |
| `relayer/deploy-role-arn` | operators |
| `relayer/host/launch-template-id` | `infra/relayer`, which launches one instance per version from it |
| `relayer/host/security-group-id` | the protocol's `30-observability`, which admits it to the OTel collector |
| `relayer/host/instance-profile-arn`, `relayer/host/role-arn` | operators |

The version's signer sits beside them at `relayer/versions/<version>/relayer-key` (a SecureString) and `relayer/versions/<version>/relayer-address`, written by `oxide relayer seed --relayer-key`. The SecureString takes no `KeyId`, so it is encrypted under the account's `alias/aws/ssm` key, like every other SecureString in this repo. The relayer's CMK covers the image and the volumes; moving SSM SecureStrings onto CMKs is one change to one write helper, for all of them at once, and not this tree's to make.

## Apply

Prerequisites are an AdministratorAccess SSO session, Terraform 1.15.x, the account's GitHub Actions OIDC provider, and an environment file under `envs/`.

```bash
export AWS_PROFILE=oxide
export ENV_NAME=dev
deploy/bootstrap.sh --tree relayer
```

The environment coordinator runs all three trees together. This short flat root is expected to finish
before protocol clears its TEE AMI wave and reaches `30-observability`, where the relayer security-group
handle is read. That is an acknowledged timing race and the lookup fails closed if the relative critical
paths change.

```text
bootstrap:state -> (bootstrap:protocol + bootstrap:resolver + bootstrap:relayer)
```

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-relayer/<env>/bootstrap.tfstate`, locked with S3 conditional writes. The per-version instance root is `oxide-relayer/<env>/versions/<version>/terraform.tfstate` — one prefix for the whole deployable, which is what lets the deploy role's S3 grant be a single line.

## Waves

[`waves.json`](waves.json) declares the one root and its flat layout, and both `deploy/bootstrap.sh`
and `deploy/util/terraform-stack.sh` read it.

## Destroying

Nothing here is destroyable today: `destroy` only touches an env whose tfvars set `ephemeral = true`,
and none does. See [the protocol bootstrap's README](../../oxide/bootstrap/README.md#destroying-a-disposable-environment).

## On prod

`env_profile.ts` sets `requiresRelayer: false` for prod, so this tree stands up the substrate and nothing ever launches from it. That is deliberate: prod is not a special case in the bootstrap, only in what runs.
