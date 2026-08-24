terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}


module "key_registry" {
  source = "git::https://github.com/aztec-labs-eng/kms.git//keygen/modules/registry?ref=v0.1.0"
  count  = fileexists(var.keys_manifest_path) ? 1 : 0

  registry_path = var.keys_manifest_path
}

locals {
  declared      = merge([for r in module.key_registry : r.keys]...)
  provisioned   = merge([for r in module.key_registry : r.provisioned]...)
  signers       = merge([for r in module.key_registry : r.signers]...)
  github_blocks = merge([for r in module.key_registry : r.github_blocks]...)

  signing_keys = { for id, k in local.provisioned : id => k if contains(["kms", "kms-remote"], k.tier) }
  wrapped_keys = { for id, k in local.provisioned : id => k if k.tier == "kms-wrapped" }

  address_keys = { for id, k in local.signing_keys : id => k if try(k.derive_address, true) }

  manifest_signer_root_arns = distinct(flatten([
    for signer in values(local.signers) : try(signer.sso_role_arns, [])
  ]))
  undeclared_signer_root_arns = setsubtract(
    toset(local.manifest_signer_root_arns),
    toset(var.operator_principal_arns),
  )

  key_human_signers = {
    for id, k in local.signing_keys : id => length(try(k.human_signers, [])) > 0 ? {
      role_arns     = [for s in k.human_signers : module.human_signer[s].role_arn]
      mfa_mechanism = "assumed-role"
      principal_tag = null
      } : length(var.operator_principal_arns) > 0 ? {
      role_arns     = var.operator_principal_arns
      mfa_mechanism = var.key_step_up_mechanism
      principal_tag = var.key_step_up_mechanism == "principal-tag" ? var.key_step_up_principal_tag : null
    } : null
  }
}

resource "terraform_data" "signing_key_inputs" {
  count = length(local.provisioned) > 0 ? 1 : 0
  input = sort(keys(local.provisioned))

  lifecycle {
    precondition {
      condition     = length(var.operator_principal_arns) > 0
      error_message = "${var.keys_manifest_path} provisions keys, so operator_principal_arns must be set in infra/environments.yaml; list position zero is the provisioning principal."
    }

    precondition {
      condition     = length(local.undeclared_signer_root_arns) == 0
      error_message = "${var.keys_manifest_path} declares SSO signer roots outside canonical operator_principal_arns: ${join(", ", local.undeclared_signer_root_arns)}."
    }
  }
}

module "human_signer" {
  source   = "git::https://github.com/aztec-labs-eng/kms.git//keygen/modules/human-signer-role?ref=v0.1.0"
  for_each = local.signers

  name          = "${var.signer_name_prefix}-${each.key}"
  sso_role_arns = each.value.sso_role_arns
  user_emails   = try(each.value.users, [])

  tags = { SignerId = each.key }
}

module "signing_key" {
  source   = "git::https://github.com/aztec-labs-eng/kms.git//keygen/modules/kms-signing-key?ref=v0.1.0"
  for_each = local.signing_keys

  name           = each.value.name
  description    = try(each.value.description, "")
  byok           = try(each.value.byok, false)
  derive_address = try(each.value.derive_address, true)
  use_case       = each.value.use_case

  blast_radius_tier = each.value.blast_radius_tier
  two_person_rule   = each.value.two_person_rule

  expected_address             = each.value.expected_address
  address_is_committed_onchain = each.value.address_is_committed_onchain

  provisioning_role_arn   = var.operator_principal_arns[0]
  key_admin_role_arns     = var.operator_principal_arns
  organization_id         = var.organization_id
  deletion_window_in_days = var.key_deletion_window_days

  human_signers = local.key_human_signers[each.key]

  tags = {
    RegistryId  = each.key
    Owner       = each.value.owner
    Tier        = each.value.tier
    UseCase     = try(each.value.use_case, "n/a")
    BlastRadius = each.value.blast_radius_tier
  }
}

module "signing_access" {
  source   = "git::https://github.com/aztec-labs-eng/kms.git//keygen/modules/kms-signing-access?ref=v0.1.0"
  for_each = local.signing_keys

  key_arn  = module.signing_key[each.key].key_arn
  key_name = each.value.name

  github = [
    for g in local.github_blocks[each.key] : {
      repo              = g.repo
      subjects          = g.subjects
      role_name         = g.role_name
      sub_repo          = try(g.sub_repo, null)
      oidc_provider_arn = var.oidc_provider_arn
    }
  ]

  workload_role_arns     = try(each.value.workload_role_arns, [])
  retiring_principal_arn = var.grant_retiring_principal_arn

  accept_no_grantees = (
    length(try(each.value.workload_role_arns, [])) == 0 &&
    length(local.github_blocks[each.key]) == 0 &&
    local.key_human_signers[each.key] != null
  )

  tags = { RegistryId = each.key }
}

module "wrapped_key" {
  source   = "git::https://github.com/aztec-labs-eng/kms.git//keygen/modules/kms-wrapped-key?ref=v0.1.0"
  for_each = local.wrapped_keys

  name        = each.value.name
  description = try(each.value.description, "")
  scheme      = local.declared[each.key].scheme
  wrap_reason = local.declared[each.key].wrap_reason
  expiry      = local.declared[each.key].expiry

  account_root_arn        = "arn:aws:iam::${var.account_id}:root"
  wrapper_role_arns       = try(each.value.wrapper_role_arns, [])
  reader_role_arns        = try(each.value.workload_reader_role_arns, [])
  deletion_window_in_days = var.key_deletion_window_days

  tags = {
    RegistryId = each.key
    Owner      = each.value.owner
    Tier       = each.value.tier
  }
}

module "wrapped_access" {
  source   = "git::https://github.com/aztec-labs-eng/kms.git//keygen/modules/kms-wrapped-access?ref=v0.1.0"
  for_each = local.wrapped_keys

  name                      = each.value.name
  workload_reader_role_arns = try(each.value.workload_reader_role_arns, [])
  no_reader_reason          = each.value.no_reader_reason
  direct_human_read_reason  = each.value.direct_human_read_reason

  tags = { RegistryId = each.key }
}

module "signing_key_ssm" {
  source   = "../ssm-params"
  env_name = var.env_name

  parameters = merge(
    {
      for id, k in module.signing_key : "${var.ssm_key_prefix}/${id}/arn" => {
        description = "KMS signing key ARN for '${id}'. Set AWS_KMS_KEY_ID to this for forge --aws."
        value       = k.key_arn
      }
    },
    {
      for id, _ in local.address_keys : "${var.ssm_key_prefix}/${id}/address" => {
        description = "Ethereum address derived from the '${id}' KMS public key."
        value       = module.signing_key[id].ethereum_address
      }
    },
    {
      for id, k in module.wrapped_key : "${var.ssm_key_prefix}/${id}/secret-arn" => {
        description = "Secrets Manager ARN holding the wrapped '${id}' material."
        value       = k.secret_arn
      }
    },
    {
      for id, s in local.key_human_signers : "${var.ssm_key_prefix}/${id}/signer-role-arn" => {
        description = "Role assumed for KMS signing with the '${id}' key."
        value       = s.role_arns[0]
      } if s != null && s.mfa_mechanism == "assumed-role"
    },
  )
}
