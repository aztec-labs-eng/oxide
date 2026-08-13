# Own state, deliberately. These keys outlive every teardown of the env around them: a KMS key can
# only be scheduled for deletion (7 days minimum, never immediate), and `derive_address` means a
# replacement key is a different Ethereum address — which would lose the ENS name it owns and the
# funding it holds. Sharing bootstrap's state would put them in the blast radius of every rip-up.
#
#   terraform init -backend-config="bucket=oxide-infra-tfstate-<account-id>" \
#                  -backend-config="key=oxide-infra/<deployment-env>/keys/terraform.tfstate" \
#                  -backend-config="region=<region>"

terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
    kms_key_id   = "alias/oxide-infra-tfstate"
  }
}
