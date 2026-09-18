# One state per (deployment env, version). `bucket`, `key` and `region` come from the deploy
# (`yarn-project/scripts/src/fleet/version_infra.ts`), which derives them from the caller account:
#
#   bucket = oxide-infra-tfstate-<account-id>
#   key    = oxide-infra/<deployment-env>/versions/<version>/terraform.tfstate
#
# The lock is the S3 conditional-write lockfile beside the state object, so the deploy role needs no
# DynamoDB grant.
terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
    kms_key_id   = "alias/oxide-infra-tfstate"
  }
}
