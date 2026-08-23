# 30-keys

This hand-applied stack provisions protocol signing keys from `keys/<env>.keys.yaml`. The resolver
has an independent registry under `infra/resolver/bootstrap/stacks/30-keys`.

Dev and staging include manifests. An environment without a manifest provisions no keys. Registry
validation comes from the pinned `kms` module.

## Lifetime

Signing keys are excluded from bootstrap destroy waves. KMS keys have delayed deletion, and derived
Ethereum addresses cannot be recreated after replacement. Retire a key by removing its manifest
entry and applying this stack.

The stack runs after its grantee roles exist.

## Published handles

Consumers read SSM rather than Terraform state:

- `/oxide/<env>/keys/<id>/arn`
- `/oxide/<env>/keys/<id>/address`
- `/oxide/<env>/keys/<id>/secret-arn` for wrapped material

Resolver handles use `/oxide/<env>/resolver/keys/<id>/*`.

## Inputs

`env_name` selects the manifest. Account placement and bootstrap values come from
[`../../../deploy.yaml`](../../../deploy.yaml). Identity inputs include provisioning and
administrator roles, organization ID, optional human signers, step-up settings, and grant retirement.

Plans fail when a non-empty registry has neither an administrator nor a provisioning role.

## Apply

```bash
export AWS_PROFILE=oxide ENV_NAME=dev
deploy/util/terraform-stack.sh plan 30-keys
deploy/util/terraform-stack.sh apply 30-keys
```

CI formats this stack but cannot initialize the private SSH-fetched `kms` modules. Plan locally
before pushing.
