# relayer

This root creates one relayer instance per `(env, version)`. `oxide relayer apply` applies it,
then stages the image and configuration over SSM.

The bootstrap root owns the launch template, encryption, networking, IAM, and ECR. This root owns only
the instance. It has no EIP or inbound ports.

## Inputs

The deploy passes `env_name` and `version_name`. The launch-template handle comes from
`/oxide/<env>/relayer/host/launch-template-id`; account placement comes from
[`deploy.yaml`](deploy.yaml).

The launch template ignores bootstrap revisions during ordinary applies. Replacing a running instance
drops its SQLite state and in-flight leases; use an explicit `terraform apply -replace`.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-relayer/<env>/versions/<version>/terraform.tfstate`

State uses S3 conditional-write locking.

## Teardown

`oxide protocol teardown` destroys this root before sweeping stray tagged hosts. Signer material
survives under the relayer version prefix for reuse.
