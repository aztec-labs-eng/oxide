# key-registry

The whole of a `30-keys` root: read a `keys/<env>.keys.yaml` manifest, provision what it declares
under KMS custody, and publish the non-secret handles to SSM.

Two roots call it — `infra/oxide/bootstrap/stacks/30-keys` and
`infra/resolver/bootstrap/stacks/30-keys`. They are the same wiring; what differs is three inputs:

| Input | Protocol | Resolver |
| --- | --- | --- |
| `keys_manifest_path` | that root's `keys/` | that root's `keys/` |
| `ssm_key_prefix` | `keys` | `resolver/keys` |
| `signer_name_prefix` | `oxide-<env>-signer` | `oxide-<env>-resolver-signer` |

The prefixes are what keep the layers apart: each deploy role is scoped to its own SSM subtree, so
neither reaches the other's keys. Change one and you change which role can read which handle.

`fileexists(keys_manifest_path)` is the per-env switch — an env with no manifest provisions nothing.
A manifest that provisions keys with no administrator and no provisioning role fails the plan, not
the apply.

The rules a manifest must satisfy come from the `kms` repo's registry module, pinned to a tag. Those
modules are fetched over SSH from a private repo, so `terraform init` needs a deploy key — which is
why CI formats these roots but does not plan them.

See [the protocol root's README](../../oxide/bootstrap/stacks/30-keys/README.md) for what consumers
read, why the root is never destroyed, and how to apply it.

## Retiring a key, and tearing a whole registry down

Retire one key by removing it from the manifest and applying. That is the supported path and the only
one you should need.

**A whole-registry teardown is not a `terraform destroy`.** The upstream `kms-signing-key` and
`kms-wrapped-key` modules mark every key resource `prevent_destroy = true`, which a caller cannot
override — not with a variable, not with `-target`. A destroy errors out on the first key and changes
nothing. That is deliberate: these keys are Ethereum identities, and a replacement is a different
address.

When an environment really is disposable and the keys really are meant to go:

```bash
cd infra/<tree>/bootstrap/stacks/30-keys

# 1. Record what you are about to orphan — you need the ARNs and the aliases after step 2.
terraform state list | grep 'module.signing_key\|module.wrapped_key'
terraform output -json 2>/dev/null
aws kms list-aliases --query "Aliases[?starts_with(AliasName,'alias/oxide-')]"

# 2. Drop the keys out of state. Everything else in the root — grants, IAM policies, SSM handles —
#    is ordinary and comes out with a normal destroy afterwards.
terraform state rm 'module.keys.module.signing_key'
terraform state rm 'module.keys.module.wrapped_key'   # only if the manifest provisions any

# 3. Now the root destroys cleanly. terraform-stack.sh refuses `destroy 30-keys`, so this one is the
#    exception that runs terraform directly, with the backend already initialised by step 1.
terraform destroy -var="env_name=<env>" -var-file=../../envs/<env>.tfvars

# 4. Schedule the keys themselves, and delete their aliases. AWS's minimum wait is 7 days; the
#    window is whatever `key_deletion_window_days` was at apply time.
aws kms delete-alias --alias-name alias/<key-name>
aws kms schedule-key-deletion --key-id <key-arn> --pending-window-in-days 7
```

Until the window elapses the key still exists, still costs $1/month, and can be cancelled with
`aws kms cancel-key-deletion`. **`key_deletion_window_days` is what decides whether that is 7 days or
30**, and it is the one thing `ephemeral` changes in these roots — so a disposable env must be marked
`ephemeral = true` *before* the keys are applied, not after.
