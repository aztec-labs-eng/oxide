# keys

The signing keys an environment's protocol depends on, under KMS custody. One Terraform root per
environment, hand-applied by an SSO Admin — it mints IAM roles, so the same rule as `bootstrap/`
applies: never a workflow.

`keys/<deployment-env>.keys.yaml` is the manifest, and its existence is the per-env switch: an env
with no manifest provisions nothing. The rules a manifest must satisfy come from the `kms` repo's
registry module, pinned to a tag.

## Why this is not part of `bootstrap/`

These keys have to outlive the environment around them.

- A KMS key can only be **scheduled** for deletion — 7 days minimum, never immediate. A destroy and
  re-apply inside that window cannot reuse the key.
- `derive_address = true` means the key *is* an Ethereum identity. A replacement key is a different
  address, which loses the ENS name that address owns and any funds it holds.

Sharing `bootstrap`'s state would put both in the blast radius of every teardown. Split out, a
rip-up destroys `bootstrap`, `deployment-env` and every version, and leaves the keys standing — so
the same deployer signs across rebuilds and the sandbox is genuinely disposable.

## What consumers read

Never this state. The root publishes non-secret handles to the SSM tree the deploy already reads:

- `/oxide/<deployment-env>/keys/<id>/arn` — set `AWS_KMS_KEY_ID` to this for `forge --aws`
- `/oxide/<deployment-env>/keys/<id>/address` — the derived Ethereum address, so a deploy can assert
  it is signing with the key the registry declares
- `/oxide/<deployment-env>/keys/<id>/secret-arn` — for `kms-wrapped` material

## Inputs

`deployment_env_name` selects the manifest and the tfvars. Account and region come from
[`../envs.json`](../envs.json), like every other root.

The rest are account-level identity facts the org owns, not something this root can derive:
`key_provisioning_role_arn`, `key_admin_role_arns`, `organization_id`, and optionally
`human_signer_role_arns` / `key_step_up_mechanism` / `key_step_up_principal_tag` /
`grant_retiring_principal_arn`. They are **placeholders** in the committed tfvars until the target
account is enrolled and its Identity Center permission set exists.

A manifest that provisions keys with neither an administrator nor a provisioning role would produce
a key nobody can administer and a grant nobody can issue, so `terraform_data.signing_key_inputs`
fails the plan rather than the apply.

## Applying

```bash
cd keys
terraform init -reconfigure \
  -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
  -backend-config="key=oxide-infra/<deployment-env>/keys/terraform.tfstate" \
  -backend-config="region=us-east-1"
terraform plan -var-file=deployment-envs/<deployment-env>.tfvars -out plan.bin
terraform apply plan.bin
```

Run after `bootstrap` (which creates the state bucket) and before the environment deploy that needs
the derived addresses funded.

## CI

`infra-roots.yml` formats this root but does not `validate` it: the `kms` modules are fetched over
SSH from a private repo, which the credential-free validate job deliberately cannot do. Validate it
locally before pushing.
