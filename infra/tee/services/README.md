# Fleet services stack

This root runs the private registrar and router ECS services, public HTTPS
ALB, lifecycle queue, DynamoDB claim and job stores, registrar secret, IAM,
and alarms. Apply the platform root first.

The [fleet apply entry point](../README.md#fleet-apply-entry-point) reads the
selected core, host, registrar, and router records from the private catalog.
Terraform receives the two ECR digests and `{path,sha256}` references for the
matching core and host. The registrar reads and hashes those records at start,
checks their Portal and token context, and downloads the L2 artifact named by
the core receipt. Its role can read only those selected catalog objects.

On a first deployment, apply with registrar count zero, seed
`TEE_REGISTRAR_FUNDED_KEYS` with `tools/deploy/bash/tee/seed_registrar_funded_keys.sh` from the
`REGISTRAR_*` inputs in SSM,
then apply with count one. The secret stays out of
Terraform state and images. A later image-only deployment applies this root
without changing the host pool. During a host update, the registrar reviews
both the old and new releases until the new host is READY and the old pool has
drained. A second services apply then removes the old release from its selection.
