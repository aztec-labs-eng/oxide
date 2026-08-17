terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# Signing keys — KMS custody. The manifest the caller points at is ours; the rules it must satisfy
# come from the kms repo's registry module, pinned to a tag. The manifest's existence is the per-env
# switch.
#
# One module, two callers: the protocol's 30-keys root and the resolver's. They differ only in which
# SSM prefix the handles land under and what the human-signer roles are called, which keeps the two
# layers' keys in separate spaces without two copies of the wiring.

module "key_registry" {
  source = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/registry?ref=v0.1.0"
  count  = fileexists(var.keys_manifest_path) ? 1 : 0

  registry_path = var.keys_manifest_path
}

locals {
  # merge() over the module's count, not a conditional: a conditional referencing
  # module.key_registry[0] evaluates both arms and errors on an env with no manifest.
  declared      = merge([for r in module.key_registry : r.keys]...)
  provisioned   = merge([for r in module.key_registry : r.provisioned]...)
  signers       = merge([for r in module.key_registry : r.signers]...)
  github_blocks = merge([for r in module.key_registry : r.github_blocks]...)

  signing_keys = { for id, k in local.provisioned : id => k if contains(["kms", "kms-remote"], k.tier) }
  wrapped_keys = { for id, k in local.provisioned : id => k if k.tier == "kms-wrapped" }

  # Which keys publish an address, decided from the manifest rather than from the module's output.
  # `ethereum_address` is null exactly when `derive_address` is false, but it is unknown until apply —
  # and an SSM parameter map whose KEY set depends on an unknown cannot be a `for_each`.
  address_keys = { for id, k in local.signing_keys : id => k if try(k.derive_address, true) }

  # An A2 key takes the signer roles this module builds; everything else takes the account-wide
  # step-up mechanism, which A2 is refused because none of its values is sound on Identity Center.
  key_human_signers = {
    for id, k in local.signing_keys : id => length(try(k.human_signers, [])) > 0 ? {
      role_arns     = [for s in k.human_signers : module.human_signer[s].role_arn]
      mfa_mechanism = "assumed-role"
      principal_tag = null
      } : length(var.human_signer_role_arns) > 0 ? {
      role_arns     = var.human_signer_role_arns
      mfa_mechanism = var.key_step_up_mechanism
      principal_tag = var.key_step_up_mechanism == "principal-tag" ? var.key_step_up_principal_tag : null
    } : null
  }
}

# A manifest that provisions keys with no administrator and no provisioning role produces a key
# nobody can administer and a grant nobody can issue. Fail the plan, not the apply.
resource "terraform_data" "signing_key_inputs" {
  count = length(local.provisioned) > 0 ? 1 : 0
  input = sort(keys(local.provisioned))

  lifecycle {
    precondition {
      condition     = length(try(trimspace(var.key_provisioning_role_arn), "")) > 0 && length(var.key_admin_role_arns) > 0
      error_message = "${var.keys_manifest_path} provisions keys, so key_provisioning_role_arn and key_admin_role_arns must be set in envs/${var.env_name}.tfvars."
    }
  }
}

module "human_signer" {
  source   = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/human-signer-role?ref=v0.1.0"
  for_each = local.signers

  name          = "${var.signer_name_prefix}-${each.key}"
  sso_role_arns = each.value.sso_role_arns
  user_emails   = try(each.value.users, [])

  tags = { SignerId = each.key }
}

module "signing_key" {
  source   = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/kms-signing-key?ref=v0.1.0"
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

  provisioning_role_arn   = var.key_provisioning_role_arn
  key_admin_role_arns     = var.key_admin_role_arns
  organization_id         = var.organization_id
  deletion_window_in_days = var.key_deletion_window_days

  # Grants take no IAM condition keys, so the step-up condition lives in the key policy.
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
  source   = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/kms-signing-access?ref=v0.1.0"
  for_each = local.signing_keys

  key_arn  = module.signing_key[each.key].key_arn
  key_name = each.value.name

  # [] rather than null for "no CI signs with this key": the variable is typed list(object) with a
  # default of [], and its own validations iterate it unguarded, so null fails them.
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

# The wrapped tier stores ciphertext in Secrets Manager under its own wrapping key. The stored
# bytes are inert without that key's policy, which is the real access control.
module "wrapped_key" {
  source   = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/kms-wrapped-key?ref=v0.1.0"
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
  source   = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/kms-wrapped-access?ref=v0.1.0"
  for_each = local.wrapped_keys

  name                      = each.value.name
  workload_reader_role_arns = try(each.value.workload_reader_role_arns, [])
  no_reader_reason          = each.value.no_reader_reason
  direct_human_read_reason  = each.value.direct_human_read_reason

  tags = { RegistryId = each.key }
}

# Key ARNs and derived addresses are not secret, so they ride the SSM anchor tree the deploy
# already reads. Publishing the address lets a deploy assert it is signing with the key the
# registry declares. Each caller's prefix is its own, so one layer's deploy role reaches its keys
# without a grant on the other's key space.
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
    # Only the assumed-role path publishes one, so its presence is the signal: a deploy that finds this
    # parameter assumes the role for the KMS call alone, and every other key stays on the ambient session.
    {
      for id, s in local.key_human_signers : "${var.ssm_key_prefix}/${id}/signer-role-arn" => {
        description = "Role a signer assumes to use the '${id}' key. Scope it to the KMS client, never to the run."
        value       = s.role_arns[0]
      } if s != null && s.mfa_mechanism == "assumed-role"
    },
  )
}
