# The state bucket already exists — the bootstrap created it — so this root has a live backend from
# its first apply. `bucket`, `key` and `region` come from the env's tfvars via
# -backend-config (see deploy/terraform.sh); a backend block cannot read variables.
#
#   terraform init -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
#                  -backend-config="key=oxide-resolver/<env>/services/terraform.tfstate" \
#                  -backend-config="region=<region>"
#
# S3-native locking rather than a DynamoDB table: the scoped deploy role that applies this root has
# no dynamodb in its permissions boundary. Encryption is the bucket's SSE-S3 default, set by
# bootstrap.sh; no root names a CMK.

terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
