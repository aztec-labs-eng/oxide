# Resolver bootstrap

The durable infrastructure behind the resolver and account-service: its own CMK, its own deploy role,
its own ECR, its own VPC, its own stores, and its own state. The protocol's bootstrap is next door in
`infra/oxide/bootstrap` and knows nothing about this one.

The resolver is a deployable in its own right — it takes protocol facts as inputs and publishes
handles of its own — so it reads `infra/resolver/envs.json` rather than the protocol's. Today that file is
a replica: the resolver runs in the same account as the protocol it fronts. A separate resolver account
is a follow-up, and this tree is shaped so it costs a data edit rather than a rewrite.

## Dependency graph

```text
00-core            resolver CMK, resolver deploy role + boundary + OIDC, the two resolver ECR repositories
    |
10-network         the resolver VPC: private subnets for the stores and the gateway's ENIs, public ones
    |                for the service host. It peers with nothing.
20-edge            resolver gateway, the service host substrate + its EIP, registration UI, every
    |                resolver secret slot, the alarm topic
20-data            Postgres, ElastiCache, and the two store URLs written into 20-edge's slots
    |
30-access          the grants: `oxide-resolver-deploy` gets its artifacts, compute and state policies
30-keys            this layer's signing keys, under KMS custody — never destroyed with the env
```

`30-access` and `30-keys` are one wave: neither reads the other, and both only need the roles and
resources the earlier stacks made.

The chain is linear rather than fanned out. The gateway's execution role is granted on the secret
ARNs by ARN, so the slots must exist before it; the stores read the gateway's and the service host's
security groups back to scope their ingress. `20-data` is still its own state for the reason
`20-tee-ami` is: RDS and ElastiCache block for many minutes on creation, and that wait must not hold
the edge's lock.

`20-edge` also owns the resolver's operator EC2 key pair, `oxide-resolver-<env>`, which
`terraform-stack.sh` creates at that stack's apply boundary. It is now the only one: the protocol's
fleet hosts and the relayer are both reached over Session Manager, so neither tree mints a pair.

Each root uses its own backend key in the account's shared state bucket, and so does the deploy-time
root the resolver deploy applies:

```text
oxide-resolver/<env>/<stack>.tfstate
oxide-resolver/<env>/services/terraform.tfstate
```

## What is here and what is not

The **secret slots** are here — the domain owner, the paymaster and bundler keys, the resolver record
owner, the Pimlico pair, the resolver circuit key, and the two store URLs. The protocol keeps
`portal-deployer-key`, `l1-rpc-url` and `etherscan-api-key`; `prover-node-url` is the relayer's.

The **service host** is here: the launch template, its security group, its instance profile and its
stable EIP are `20-edge`'s, and it runs in the resolver VPC's first public subnet. The instance itself is
still `infra/resolver/services`', which launches it from the template and associates the EIP. Both halves
of the resolver are now inside one VPC, so the store admits the watcher by security group and the
resolver VPC peers with nothing.

One thing left with the protocol: the resolver VPC has no route to the protocol's OTel collector, which
runs in the default VPC. Nothing in this layer exported telemetry to it, so nothing regressed — but
resolver telemetry now needs a sink of its own.

The **access grants** are here. `30-access` attaches three inline policies to `oxide-resolver-deploy`, and
the protocol's `oxide-deploy` is no longer granted on this layer's CMK, its images, its host or its
gateway. The policies are written out in the root rather than through `modules/deploy-role`: that
module is the protocol's role, shaped around a TEE fleet this layer does not have.

Everything the layer owns is granted by prefix — `/oxide/<env>/resolver/*` (its signing-key handles
included, since the key split), `oxide/<env>/resolver/*`, and `oxide-resolver/<env>/*` in the state
bucket. Everything else is the seam and every row of it is named: the shared L1 facts, three
env-manifest handles, eight per-version protocol reads, three protocol input secrets, and the three
per-version parameters the resolver itself owns (its L2 account, that account's re-derivation
material, and its fee-juice claim), which sit in the protocol's version space because they are scoped
to a version.

One grant crosses to the protocol and is worth knowing about. The resolver publishes
`resolverGatewayUrl` and `accountServiceUrl` into oxide's env manifest. Protocol `20-platform` owns a
named managed policy granting `PutObject` on that one object, invalidation on its distribution and a
data-key grant on the protocol CMK scoped by `kms:ViaService = s3`; resolver `30-access` attaches it
to this tree's deploy role by deterministic ARN. The manifest bucket's *resource* policy deliberately
does not name this role: doing so would stop protocol `20-platform` applying until this tree had minted
it, and same-account S3 access is granted when either policy allows. A separate resolver account would
have to add that half.

Every SSM parameter this tree writes sits under `/oxide/<env>/resolver/*`, and every secret under `oxide/<env>/resolver/*`. The protocol keeps `/oxide/<env>/shared/*` and the root of the secret scope; the relayer's space is `/oxide/<env>/relayer/*`, written by the relayer's own tree. Env first, layer second, because no grant ever spans two envs — and the layer segment is what lets two deploy roles in one account be scoped apart. `modules/secrets` writes an allow-only resource policy, and same-account access is granted if either policy allows, so one flat prefix would have made the role split nominal.

## Apply

Prerequisites are an AdministratorAccess SSO session, Terraform 1.15.x, the account's GitHub Actions
OIDC provider and an environment file under `envs/`.

```bash
export AWS_PROFILE=oxide
export ENV_NAME=dev
deploy/bootstrap.sh --tree resolver
```

After its singleton shared-state node, the environment coordinator runs all three trees together. Two
late dependencies deliberately rely on their current relative critical paths:

```text
relayer flat root --------------------------> protocol 30-observability
protocol 20-platform managed policy -------> resolver 30-access attachment
```

Protocol reaches policy creation before this tree clears its slower edge and data waves today, so
`30-access` attaches by deterministic ARN without reading protocol outputs. The attach fails closed if
the policy is not there. Likewise, protocol reaches observability only after its TEE AMI build, while
the relayer is one short flat root. These are acknowledged timing races; if the critical paths change,
promote the corresponding dependency to a graph edge. Nothing else crosses.

To operate one state directly:

```bash
OXIDE_TREE=resolver deploy/util/terraform-stack.sh plan 20-edge
```

## Signing keys

`30-keys` is this layer's own key registry, a mirror of the protocol's in its own tree and its own
state. Since the split no key straddles the two layers:

| Key | Signs |
| --- | --- |
| `deployer` | the resolver's L1 contract deploys, and the ENS `setResolver` |
| `resolver-record-owner` | the resolver record's creation and every cutover repoint |
| `domain-owner`, `paymaster-signer`, `bundler` | declared; account-service's identities. `domain-owner` exists only where the env's profile generates its own — elsewhere the owner is an address we are handed and no key here has domain authority |
| `resolver-circuit`, `l2-resolver-account` | declared; wrapped, not KMS-native |

The id `deployer` is deliberately the same as the protocol's. `deployerAccount(state)` resolves it
through whichever layer's key prefix the caller is in — `/oxide/<env>/resolver/keys/*` here,
`/oxide/<env>/keys/*` there — so one code path serves both and the namespace does the work. The KMS
key *names* (`oxide-<env>-resolver-deployer` vs `oxide-<env>-deployer`) are what tell them apart in
the console.

The two deployers are independent EOAs and each needs funding. Nothing on chain ties them together:
`AccountRegistry`'s constructor takes `(verifier, domainOwner)` with no owner and no deployer check,
the protocol reads `accountRegistry` as a plain address to pass to `Pool`, and no address on either
side is derived from the other's deployer. The single handover is **ownership of the ENS name**,
which has to sit with this key because the `ens` step calls `setResolver` as it — free on an env rebuilt
from scratch, a one-time name transfer on a live one.

`30-keys` is in this tree's apply waves and in none of its destroy waves, so it survives the env
being rebuilt around it — [the protocol root's README](../../oxide/bootstrap/stacks/30-keys/README.md)
has why, and it holds for both trees.

The apply and destroy orders are [`waves.json`](waves.json), which `deploy/bootstrap.sh` and
`deploy/util/terraform-stack.sh` both read. Nothing in this tree is destroyable today in any case:
`destroy` only touches an env whose tfvars set `ephemeral = true`, and none does.
