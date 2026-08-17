# The resolver's signing keys, under KMS custody. The wiring is `modules/key-registry`, shared with
# the protocol's root; what is resolver-specific is the manifest, the SSM prefix and the signer names.
#
# Its own root because these keys must outlive the environment around them. A KMS key can only be
# scheduled for deletion, never deleted immediately, and `derive_address` means a replacement key is
# a different Ethereum address — losing the ENS name that address owns and the funds it holds. So a
# rip-up destroys bootstrap, env and every version, and leaves this root alone.
#
# The handles land under the resolver's own prefix, so its deploy role reaches them without a grant
# on oxide's key space and vice versa: /oxide/<env>/resolver/keys/<id>/{arn,address}.

module "keys" {
  source = "../../../../modules/key-registry"

  env_name           = var.env_name
  account_id         = local.account_id
  keys_manifest_path = "${path.module}/keys/${var.env_name}.keys.yaml"
  ssm_key_prefix     = "resolver/keys"
  signer_name_prefix = "oxide-${var.env_name}-resolver-signer"
  oidc_provider_arn  = local.oidc_provider_arn

  key_deletion_window_days     = var.ephemeral ? 7 : 30
  key_provisioning_role_arn    = var.key_provisioning_role_arn
  key_admin_role_arns          = var.key_admin_role_arns
  organization_id              = var.organization_id
  human_signer_role_arns       = var.human_signer_role_arns
  key_step_up_mechanism        = var.key_step_up_mechanism
  key_step_up_principal_tag    = var.key_step_up_principal_tag
  grant_retiring_principal_arn = var.grant_retiring_principal_arn
}
