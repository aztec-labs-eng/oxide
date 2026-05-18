# env-registry

Single source of truth for the `local | dev | staging | prod` enum and the per-env tuple (`account_id`, `aws_region`, `l1.chain_id`, `l2.chain_id`, …). Lives at the root of the Terraform graph (one apply produces the registry; all envs and downstream codegen read from it).

## Why

Cross-language constants (`BRIDGE_CONSTANT_SECRET_HASH`, `FORCED_EXIT_NULLIFIER_COUNT`, etc.) are pinned by tests; *env tuples* are pinned by this module. Without it the TS workspace, the Noir circuits, and the Terraform stacks each grow their own copy of "what `dev` means" and drift.

## Consumers

- `yarn-project/scripts/src/generated/env-registry.json` — refreshed by a post-apply step:

  ```bash
  terraform -chdir=terraform/envs/dev output -raw env_registry_json \
    > yarn-project/scripts/src/generated/env-registry.json
  ```

- TS types (`scripts/codegen/env-registry.ts`, Phase 0.5 IMPROVE) — generated from the same JSON so the rest of the workspace gets autocomplete and exhaustiveness checks.

## Usage

```hcl
module "envs" {
  source = "../../modules/env-registry"

  envs = {
    local = {
      account_id = "local"
      aws_region = "us-east-1"
      l1 = { chain_id = 31337 }
      l2 = { chain_id = 31337 }
    }
    dev = {
      account_id = "694559095512"
      aws_region = "us-east-1"
      l1 = { chain_id = 11155111 }
      l2 = { chain_id = 11155111 }
    }
    staging = {
      account_id = "TBD"
      aws_region = "us-east-1"
      l1 = { chain_id = 11155111 }
      l2 = { chain_id = 11155111 }
    }
    prod = {
      account_id = "TBD"
      aws_region = "us-east-1"
      l1 = { chain_id = 1 }
      l2 = { chain_id = 1 }
    }
  }
}
```
