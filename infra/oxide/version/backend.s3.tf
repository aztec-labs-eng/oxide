# The state bucket already exists — the bootstrap created it — so unlike the bootstrap this root has a
# live backend from its first apply. `bucket`, `key` and `region` are absent because a backend block
# cannot read variables and they differ per account and per version; the deploy passes all three with
# -backend-config (see deploy/terraform.sh).
#
#   terraform init -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
#                  -backend-config="key=oxide-infra/<env>/versions/<version>/terraform.tfstate" \
#                  -backend-config="region=<region>"
#
# Locking is S3-native (a conditional-write lock object beside the state) rather than a DynamoDB
# table: the scoped deploy role that applies this root has no dynamodb in its permissions boundary,
# and widening the boundary to add a lock table is a worse trade than using the lock S3 already
# provides. Encryption is the bucket's SSE-S3 default — bootstrap.sh sets it, and no root names a CMK.

terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
