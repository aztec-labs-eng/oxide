# key-registry

This module reads one keys manifest, provisions its declared custody modules, and publishes non-secret
handles to SSM.

Protocol and resolver `30-keys` roots share it with different manifest paths, SSM prefixes, and
signer-name prefixes. A missing manifest provisions nothing. Plans reject a non-empty registry
without administrators or a provisioning role.

The ordered canonical `operator_principal_arns` list supplies both: entry zero provisions, while
the full list administers keys and forms the raw human trust root. A manifest may select an
Identity Center role from that list as the trust root for an intermediate signer such as resolver
`ops`; ordinary IAM roles remain valid provisioners and administrators. The upstream signer module
requires the selected signer roots to be reserved `AWSReservedSSO_*` roles and never grants
`sts:TagSession`.

The pinned `kms` modules are fetched over SSH and require repository credentials during init.

## Key retirement

Retire one key by removing its manifest entry and applying. KMS resources use `prevent_destroy`, so
whole-registry teardown requires an explicit state handoff before ordinary Terraform destruction.

For an approved disposable-registry teardown:

1. Record key resources, outputs, ARNs, and aliases.
2. Remove protected key modules from Terraform state.
3. Destroy the remaining registry resources directly with the initialized backend.
4. Delete aliases and schedule each KMS key’s deletion.

```bash
cd infra/<tree>/bootstrap/stacks/30-keys
terraform state list
terraform output -json
aws kms list-aliases --query "Aliases[?starts_with(AliasName,'alias/oxide-')]"
terraform state rm 'module.keys.module.signing_key'
terraform state rm 'module.keys.module.wrapped_key'
(cd ../../../../.. && ./oxide config terraform --env <env> --tree <tree> --json) >/tmp/bootstrap.tfvars.json
terraform destroy -var="env_name=<env>" -var-file=/tmp/bootstrap.tfvars.json
aws kms delete-alias --alias-name alias/<key-name>
aws kms schedule-key-deletion --key-id <key-arn> --pending-window-in-days 7
```

Omit the wrapped-key state command when unused. AWS permits cancellation during the configured
deletion window. Mark disposable environments ephemeral before key creation to select the shorter
window.
