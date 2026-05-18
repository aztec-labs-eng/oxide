# ssm-params

SSM Parameter Store wrapper for **non-secret** environment config. Use for things like chain IDs, RPC URLs, CloudFront distribution IDs, ECR repo URLs — anything `cd-dev.yml` reads at deploy time and that's safe to log.

Refuses `SecureString` outright. Secrets live in [`../secrets/`](../secrets/) (Secrets Manager), which is purpose-built for rotation, replication, and resource policies.

## Usage

```hcl
module "dev_config" {
  source = "../../modules/ssm-params"
  env    = "dev"

  parameters = {
    "l1/chain-id" = {
      description = "L1 chain ID. Sepolia for dev."
      value       = "11155111"
    }
    "l1/rpc-url" = {
      description = "L1 RPC endpoint used by deploy:bridge and the indexer."
      value       = "https://sepolia.infura.io/v3/<key>"
    }
    "l2/aztec-version" = {
      description = "Aztec testnet bundle version. Matches yarn-project/*/package.json + noir-projects/*/Nargo.toml pin."
      value       = "4.3.0-nightly.20260513"
    }
    "ecr/oxide-tee" = {
      description = "ECR URI for the EIF wrapper image. Set by post-apply of the oxide-ecr module."
      value       = module.ecr.repository_urls["oxide-tee"]
    }
  }

  tags = { "oxide:env" = "dev" }
}
```

## Naming convention

All parameter names are `/oxide/<env>/<key>`. The `env` is enforced by the module variable; the `<key>` is whatever the consumer puts in the map. This gives a single IAM wildcard for env-wide reads:

```json
{
  "Effect": "Allow",
  "Action": "ssm:GetParameter*",
  "Resource": "arn:aws:ssm:us-east-1:694559095512:parameter/oxide/dev/*"
}
```

Slash-segmented keys (`l1/rpc-url`, `ecr/oxide-tee`) render in the SSM console as a tree, which makes browsing tolerable.

## Tier selection

- `Standard` (default): 4 KiB max value, no parameter policies, free.
- `Advanced`: 8 KiB max, supports parameter policies (expiration, notification on change), ~$0.05/parameter/month. Only use when you actually need a policy.

## Migration

```sh
terraform import 'module.dev_config.aws_ssm_parameter.this["l1/chain-id"]' /oxide/dev/l1/chain-id
```
