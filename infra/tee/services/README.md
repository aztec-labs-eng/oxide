# Fleet services stack

This root deploys the private registrar and router ECS services, public HTTPS
ALB, lifecycle event queue, DynamoDB claim/job stores, registrar secret path,
IAM, and alarms. Apply the platform root first. The services root reads its
state and the shared ingress certificate from SSM.

Use the [TEE fleet apply entry point](../README.md#fleet-apply-entry-point).
Its only release input is a pinned TEE receipt reference. The preparation
helper supplies fleet ID, image digests, manifest pin, Portal code hash,
Portal creation block, pinned L2 token artifact, and registrar count to
Terraform. The domain is derived from the fleet ID. The state bucket, public
zone, alarm topic, and release KMS key are Terraform defaults.

The core receipt gets the Portal creation block from Etherplan's verified
creation proof and pins a class-matched `OxideToken.json` artifact. The TEE
release receipt copies both from that pinned core receipt. The registrar uses
the block as the start of its `TEEAdded` recovery scan and downloads the exact
artifact version and SHA256 before interacting with the L2 token.

After the count-zero apply, export `terraform output -json` or use the apply
script's `services-outputs.json`. Seed `TEE_REGISTRAR_FUNDED_KEYS` with
[`seed_env_secrets.sh`](../../../tools/deploy/bash/shared/seed_env_secrets.sh),
then apply at registrar count one. No funded key belongs in Terraform state or
a container image.

The service configuration uses a single registrar task and a stop-before-start
deployment to serialize use of its funded accounts. The per-instance claim
still fences crash recovery. Scale-out of registrar tasks requires a separately
reviewed account nonce and transaction-journal design.
