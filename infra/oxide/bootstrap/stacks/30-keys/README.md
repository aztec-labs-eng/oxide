# 30-keys

The signing keys an environment's protocol depends on, under KMS custody. A wave-30 bootstrap stack,
hand-applied by an SSO Admin like every other — it mints IAM roles, so the same rule applies: never a
workflow.

`keys/<env>.keys.yaml` is the manifest, and its existence is the per-env switch: an env
with no manifest provisions nothing. The rules a manifest must satisfy come from the `kms` repo's
registry module, pinned to a tag.

The wiring is [`modules/key-registry`](../../../../modules/key-registry), shared with the resolver's
root; this root is the three inputs that make the keys the protocol's.

This root holds the **protocol's** keys and only those. The resolver has its own, in its own tree at
`infra/resolver/bootstrap/stacks/30-keys`, with its own state and its own manifest — since the split
no key straddles the two layers and neither root grants anything to the other's deploy role.

`keys/dev.keys.yaml` is the only manifest in the tree. **Every identity ARN it depends on is a
placeholder** in `envs/dev.tfvars` — they are Identity Center role ARNs, account-specific with a
generated suffix, so nothing here can derive them. An apply fails on them rather than provisioning a
key nobody can administer: IAM rejects a non-existent principal in a trust policy.

## Why this is never destroyed

It is stood up with the rest of a base env, and it is the one stack a teardown must not reach: these
keys have to outlive the environment around them.

- A KMS key can only be **scheduled** for deletion — 7 days minimum, never immediate. A destroy and
  re-apply inside that window cannot reuse the key.
- `derive_address = true` means the key *is* an Ethereum identity. A replacement key is a different
  address, which loses the ENS name that address owns and any funds it holds.

So `bootstrap.sh` lists this stack in its apply waves and in none of its destroy waves — an
omission you can read, not a flag — and `terraform-stack.sh` refuses `destroy 30-keys` outright. A
rip-up takes every other stack, `env` and every version, and leaves the keys standing, so
the same deployer signs across rebuilds. Retire a single key by removing it from the manifest and
applying.

It sits in wave 30 because it grants to roles built earlier: `oxide-deploy` from `10-core` and the
registrar role from `20-tee-fleet`. KMS validates a grantee when the grant is created, so it cannot
run before them. It no longer waits on the resolver tree — that was the resolver record owner and a
shared deployer, and both moved to the resolver's own root.

## What consumers read

Never this state. The root publishes non-secret handles to the SSM tree the deploy already reads:

- `/oxide/<env>/keys/<id>/arn` — set `AWS_KMS_KEY_ID` to this for `forge --aws`. The resolver's are
  at `/oxide/<env>/resolver/keys/<id>/arn`, which is what keeps the two deploy roles apart
- `/oxide/<env>/keys/<id>/address` — the derived Ethereum address, so a deploy can assert
  it is signing with the key the registry declares
- `/oxide/<env>/keys/<id>/secret-arn` — for `kms-wrapped` material

## Inputs

`env_name` selects the manifest, and the runner passes it. Account and region come from
[`../../../envs.json`](../../../envs.json), like every other root; the remaining inputs live in the
shared `bootstrap/envs/<env>.tfvars` with every other stack's settings.

The rest are account-level identity facts the org owns, not something this root can derive:
`key_provisioning_role_arn`, `key_admin_role_arns`, `organization_id`, and optionally
`human_signer_role_arns` / `key_step_up_mechanism` / `key_step_up_principal_tag` /
`grant_retiring_principal_arn`. They are **placeholders** in the committed tfvars until the target
account is enrolled and its Identity Center permission set exists.

A manifest that provisions keys with neither an administrator nor a provisioning role would produce
a key nobody can administer and a grant nobody can issue, so `terraform_data.signing_key_inputs`
fails the plan rather than the apply.

## Applying

Through the same runner as every other stack, which handles the backend wiring:

```bash
export AWS_PROFILE=oxide ENV_NAME=dev
deploy/util/terraform-stack.sh plan  30-keys
deploy/util/terraform-stack.sh apply 30-keys
```

`deploy/bootstrap.sh` runs it as part of wave 30. Either way it lands before the environment
deploy that needs the derived addresses funded.

## CI

`infra-bootstrap.yml` formats this stack but leaves it out of the wave-30 plan matrix: the `kms`
modules are fetched over SSH from a private repo and `oxide-ci-readonly` has no deploy key, so
`terraform init` cannot resolve them. Plan it locally before pushing.
