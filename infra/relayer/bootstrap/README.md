# relayer bootstrap

This per-environment root owns the relayer CMK, ECR repository, deploy role, host launch template,
security group, instance profile, and published handles.

The host uses the default VPC without inbound ports, a public address, or SSH. Operators connect
through Session Manager.

## Access

`oxide-relayer-deploy` can manage:

- The relayer ECR repository and CMK.
- `oxide-relayer/<env>/*` Terraform state.
- Instances created from the relayer launch template.
- SSM Run Command on `oxide:tier = relayer-host` instances.
- `/oxide/<env>/relayer/*` parameters.

Protocol reads are individually scoped. The role cannot read the whole version prefix containing L2
account and fee-juice claim secrets. `oxide relayer secrets` seeds `prover-node-url`.

## Handles

Published under `/oxide/<env>/relayer/*`:

| Parameter                                    | Consumer                 |
| -------------------------------------------- | ------------------------ |
| `ecr/oxide-relayer-uri`                      | Image build and deploy   |
| `kms-key-arn`, `kms-alias`                   | Operators                |
| `deploy-role-arn`                            | Operators                |
| `host/launch-template-id`                    | Per-version relayer root |
| `host/security-group-id`                     | Protocol observability   |
| `host/instance-profile-arn`, `host/role-arn` | Operators                |

Version signer material uses `relayer/versions/<version>/relayer-key` and
`relayer/versions/<version>/relayer-address`.

## Apply

```bash
export AWS_PROFILE=oxide
./oxide relayer bootstrap --env dev
```

[`../deploy.yaml`](../deploy.yaml) defines the root and state layout. State is
`oxide-relayer/<env>/bootstrap.tfstate` with S3 locking.

Destroy requires `ephemeral: true`. Production provisions the substrate but launches no relayer
while its environment profile sets `requiresRelayer: false`.
