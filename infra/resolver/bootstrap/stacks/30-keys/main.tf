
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
