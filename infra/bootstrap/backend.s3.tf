# Always active. `scripts/state-backend.sh` creates the bucket and its KMS key before the first
# apply, so there is no local-state phase and nothing to migrate — this root has never managed the
# storage it writes to. See README.md.
#
# `bucket`, `key` and `region` are deliberately absent. They differ per account and
# per env, and a backend block cannot read Terraform variables — hardcoding them
# points every env at whichever one was written last. scripts/bootstrap.sh derives
# all three from the selected deployment-envs/<deployment-env>.tfvars and passes them with -backend-config.
# By hand:
#
#   terraform init -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
#                  -backend-config="key=oxide-infra/<deployment-env>/terraform.tfstate" \
#                  -backend-config="region=<region>"
#
# The KMS alias below carries the same name in every account, so it is safe to pin.
#
# `use_lockfile` rather than a DynamoDB table, matching infra/version, infra/deployment-env and
# infra/keys — one locking mechanism across every root in the repo.
#
# These names are dedicated to oxide-infra (the `oxide-infra-` prefix) so this
# repo's state never collides with the legacy `oxide-tfstate-*` bucket the oxide
# repo's terraform still uses during the migration.

terraform {
  backend "s3" {
    use_lockfile = true
    encrypt      = true
    kms_key_id   = "alias/oxide-infra-tfstate"
  }
}
