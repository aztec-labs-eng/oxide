# The state bucket already exists — the bootstrap created it — so this root has a live backend from
# its first apply. `bucket`, `key` and `region` come from the deployment env's tfvars via
# -backend-config (see deploy/deployment-env-tf.sh); a backend block cannot read variables.
#
#   terraform init -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
#                  -backend-config="key=oxide-infra/<deployment-env>/deployment-env/terraform.tfstate" \
#                  -backend-config="region=<region>"
#
# S3-native locking rather than the bootstrap's DynamoDB table: the scoped deploy role that applies
# this root has no dynamodb in its permissions boundary.

terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
    kms_key_id   = "alias/oxide-infra-tfstate"
  }
}
