# The state bucket already exists — the bootstrap created it. `bucket`, `key` and `region` come from
# envs.json via -backend-config (see deploy/util/terraform.sh); a backend block cannot read variables.
#
#   terraform init -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
#                  -backend-config="key=oxide-infra/<env>/versions/<version>/relayer/terraform.tfstate" \
#                  -backend-config="region=<region>"
#
# The key sits under the version's prefix beside the fleet's own state rather than in it: same
# lifetime, different owner, and a version teardown destroys both.
#
# S3-native locking rather than a DynamoDB table, matching the other deploy-applied roots.
# Encryption is the bucket's SSE-S3 default, set by bootstrap.sh; no root names a CMK.

terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
