# secrets

AWS Secrets Manager wrapper. One secret per module call.

The module owns the **metadata** (name, description, KMS key, recovery window, replication targets, resource policy). It deliberately does NOT own the **value** — secret material is set out-of-band with `aws secretsmanager put-secret-value` so plain-text secrets never land in Terraform state, plan output, or PR diffs.

## Usage

```hcl
module "bridge_deployer_key" {
  source      = "../../modules/secrets"
  name        = "oxide/dev/bridge-deployer-key"
  description = "Dev L1 deployer EOA private key. 32-byte hex. Funded on Sepolia."
  kms_key_arn = aws_kms_key.dev.arn

  allowed_reader_arns = [
    module.cd_dev_role.arn,
  ]

  tags = { "oxide:env" = "dev" }
}
```

Populate the value out-of-band:

```sh
aws secretsmanager put-secret-value \
  --secret-id 'oxide/dev/bridge-deployer-key' \
  --secret-string "$(< /tmp/dev-deployer.key)" \
  --profile oxide

# Verify (will print the value — don't pipe to screen on a shared machine).
aws secretsmanager get-secret-value \
  --secret-id 'oxide/dev/bridge-deployer-key' \
  --query SecretString --output text \
  --profile oxide | wc -c
```

## Naming convention

The `oxide/<env>/<purpose>` shape buys two things:

1. **Console grouping.** Secrets Manager renders slash-delimited names as a tree.
2. **IAM wildcard.** A role that needs every dev secret can target `arn:aws:secretsmanager:<region>:<account>:secret:oxide/dev/*` instead of enumerating each ARN.

The validator on `var.name` enforces this shape.

## Recovery window

Default 30 days. AWS minimum for scheduled deletion is 7. Setting `recovery_window_in_days = 0` deletes the secret immediately on destroy — useful for ephemeral test secrets, dangerous for shared ones. The module precondition lets you pick either 0 or `>= 7` but blocks the foot-gun in between.

## Resource policy

By default the secret relies on identity-based IAM (`secretsmanager:GetSecretValue` on the secret's ARN granted to a role). Set `allowed_reader_arns` to attach a resource policy that further restricts which principals can read — useful for cross-account access or for limiting a secret to a specific service role.

## Migration / import

```sh
terraform import 'module.bridge_deployer_key.aws_secretsmanager_secret.this' oxide/dev/bridge-deployer-key
```

The value (set previously via `put-secret-value`) is untouched by the import; only the metadata comes under terraform.

## Ownership and rotation

This module is metadata-only — it deliberately doesn't know who owns the value or when to rotate it. That policy lives next to the env runbook, per secret:

- **`oxide/<env>/bridge-deployer-key`** — see [terraform/envs/README.md → Bridge deployer key — ownership and rotation](../../envs/README.md#bridge-deployer-key--ownership-and-rotation). Default cadence: 90 days, immediate on exposure.

Any new secret added through this module should get a corresponding row in that section (or its own policy doc if the lifecycle is materially different).
