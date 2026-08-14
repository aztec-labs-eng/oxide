# =============================================================================
#  Signing keys — KMS custody
# =============================================================================
#
# The manifest in keys/ is ours; the rules it must satisfy come from the platform's registry
# module and cannot be weakened here, which is why these modules are sourced from the kms repo
# rather than vendored into ../modules/. Pinned to a tag so a rule change lands as a reviewed
# bump rather than arriving mid-apply: a new rule failing the plan is the module doing its job.
#
# Prod only, and the manifest's existence is the switch. Testnet key material stays in Secrets
# Manager — a Sepolia key is a throwaway and the custody ceremony is not free. Removing a manifest
# whose keys exist fails the plan rather than deleting them, because every key carries
# prevent_destroy.

locals {
  keys_manifest = "${path.module}/keys/${var.env_name}.keys.yaml"
}

module "key_registry" {
  source = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules/registry?ref=v0.1.0"
  count  = fileexists(local.keys_manifest) ? 1 : 0

  registry_path = local.keys_manifest
}

locals {
  # kms-wrapped and enclave-only entries are inventory, not a build list: sending them to
  # kms-signing-key creates an ordinary secp256k1 key for material whose premise is that KMS
  # cannot hold it. The registry refuses a provision block on those tiers; this states the same
  # intent in the wiring.
  #
  # merge() over the module's count, not a conditional — a conditional referencing
  # module.key_registry[0] evaluates both arms and so errors on an env with no manifest.
  signing_keys = merge([
    for r in module.key_registry : {
      for id, k in r.provisioned : id => k if contains(["kms", "kms-remote"], k.tier)
    }
  ]...)

  # The manifest's old single-object `github` shape is refused by a rule, and this output is the
  # one place the list shape is understood.
  key_github_blocks = merge([for r in module.key_registry : r.github_blocks]...)
}

# A manifest that provisions keys with no administrator and no provisioning role produces a key
# nobody can administer and a grant nobody can issue. Fail the plan, not the apply.
resource "terraform_data" "signing_key_inputs" {
  count = length(local.signing_keys) > 0 ? 1 : 0
  input = sort(keys(local.signing_keys))

  lifecycle {
    precondition {
      condition     = length(try(trimspace(var.key_provisioning_role_arn), "")) > 0 && length(var.key_admin_role_arns) > 0
      error_message = "keys/${var.env_name}.keys.yaml provisions keys, so key_provisioning_role_arn and key_admin_role_arns must be set in envs/${var.env_name}.tfvars."
    }

    # A key with no CI block and no workload role signs through the human path or not at all.
    precondition {
      condition = alltrue([
        for id, k in local.signing_keys :
        length(local.key_github_blocks[id]) > 0 || length(try(k.workload_role_arns, [])) > 0
      ]) || length(var.human_signer_role_arns) > 0
      error_message = "keys/${var.env_name}.keys.yaml provisions a key with no CI block and no workload_role_arns, so human_signer_role_arns must be set in envs/${var.env_name}.tfvars — without it the key has no signing path."
    }
  }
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

  # Not optional: every principal outside key_admin_role_arns is denied the escalation-capable
  # actions, and a key with no administrator is recoverable only through AWS Support.
  provisioning_role_arn = var.key_provisioning_role_arn
  key_admin_role_arns   = var.key_admin_role_arns
  organization_id       = var.organization_id

  # Grants take no IAM condition keys, so the step-up condition lives in the key policy. Every key
  # here gets the human path, not just A2: prod deploys run from a laptop rather than CI, and the
  # deployer transits portal ownership on mainnet before renouncing it.
  #
  # aws:MultiFactorAuthPresent is not populated for IAM Identity Center principals, which is what
  # our SSO issues — `iam-mfa` would emit a statement that never matches. key_step_up_mechanism
  # defaults to principal-tag for that reason and is unverified against the live tenant.
  human_signers = length(var.human_signer_role_arns) > 0 ? {
    role_arns     = var.human_signer_role_arns
    mfa_mechanism = var.key_step_up_mechanism
    principal_tag = var.key_step_up_principal_tag
  } : null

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

  # Always a list — the module's validations iterate it, so null fails the plan on any key with
  # no CI block, which on prod is every key.
  github = [
    for g in local.key_github_blocks[each.key] : {
      repo              = g.repo
      subjects          = g.subjects
      role_name         = g.role_name
      sub_repo          = try(g.sub_repo, null)
      oidc_provider_arn = local.oidc_provider_arn
    }
  ]

  workload_role_arns = try(each.value.workload_role_arns, [])

  # Revocation without an apply against the state that issued the grant.
  retiring_principal_arn = var.grant_retiring_principal_arn

  # Prod's deployer has no CI role and no workload: the key policy's human path is the whole of
  # its access, which is deliberate rather than a forgotten input.
  accept_no_grantees = (
    length(try(each.value.workload_role_arns, [])) == 0 &&
    length(local.key_github_blocks[each.key]) == 0 &&
    length(var.human_signer_role_arns) > 0
  )

  tags = { RegistryId = each.key }
}

# The key id and its derived address are not secret, so they ride the same SSM anchor tree the
# deploy already reads. Publishing the address lets a deploy assert the key it is about to sign
# with is the one the registry says it should be.
module "signing_key_ssm" {
  source = "../modules/ssm-params"
  env    = var.env_name

  # Keyed off the manifest, not the module outputs: a for_each key that waits on the created
  # key's derived address is unknown on the first plan and fails it.
  parameters = merge(
    {
      for id, k in local.signing_keys : "keys/${id}/arn" => {
        description = "KMS signing key ARN for '${id}'. Set AWS_KMS_KEY_ID to this for forge --aws."
        value       = module.signing_key[id].key_arn
      }
    },
    {
      for id, k in local.signing_keys : "keys/${id}/address" => {
        description = "Ethereum address derived from the '${id}' KMS public key."
        value       = module.signing_key[id].ethereum_address
      } if try(k.derive_address, true)
    },
  )
}
