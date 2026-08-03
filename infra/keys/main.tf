# Oxide's signing keys. The manifest below is ours; the rules it must satisfy come from the
# platform's registry module and cannot be weakened here — which is why these modules are sourced
# from the kms repo rather than vendored into infra/modules/.
#
# Pinned to a tag so a rule change lands as a reviewed bump rather than arriving mid-apply. Bump
# KMS_REF deliberately and re-plan; a new rule failing the plan is the module doing its job.

locals {
  kms_ref = "v0.1.0"
  kms_src = "git::ssh://git@github.com/aztec-labs-eng/kms.git//keygen/modules"
}

module "registry" {
  source        = "${local.kms_src}/registry?ref=${local.kms_ref}"
  registry_path = "${path.module}/envs/${var.env_name}.keys.yaml"
}

locals {
  # kms-wrapped and enclave-only entries are inventory, not build list. Sending them to
  # kms-signing-key creates an ordinary secp256k1 KMS key for a key whose premise is that KMS
  # cannot hold it. The registry rejects a provision block on those tiers; this filter states the
  # same intent in the wiring.
  kms_keys = { for id, k in module.registry.provisioned : id => k if contains(["kms", "kms-remote"], k.tier) }
}

module "signing_key" {
  source   = "${local.kms_src}/kms-signing-key?ref=${local.kms_ref}"
  for_each = local.kms_keys

  name           = each.value.name
  description    = try(each.value.description, "")
  byok           = try(each.value.byok, false)
  derive_address = try(each.value.derive_address, true)
  use_case       = each.value.use_case

  blast_radius_tier = each.value.blast_radius_tier
  two_person_rule   = each.value.two_person_rule

  expected_address             = each.value.expected_address
  address_is_committed_onchain = each.value.address_is_committed_onchain

  # Account-specific, so injected here rather than declared in the manifest. Not optional: every
  # principal outside key_admin_role_arns is denied the escalation-capable actions, and a key with
  # no administrator is recoverable only through AWS Support.
  provisioning_role_arn = var.provisioning_role_arn
  key_admin_role_arns   = var.key_admin_role_arns
  organization_id       = var.organization_id

  # Grants take no IAM condition keys, so a step-up condition lives in the key policy.
  #
  # We tighten the platform rule: every prod key gets the human path, not just A2. Prod deploys run
  # from a laptop rather than CI, and the deployer transits portal ownership on mainnet before
  # renouncing it.
  #
  # aws:MultiFactorAuthPresent is not populated for IAM Identity Center principals, which is what
  # our SSO issues — `iam-mfa` would emit a statement that never matches. var.human_step_up_mechanism
  # defaults to principal-tag for that reason and is unverified against the live tenant.
  human_signers = (
    length(var.human_signer_role_arns) > 0 &&
    (try(each.value.use_case, "") == "A2" || var.env_name == "prod")
    ) ? {
    role_arns     = var.human_signer_role_arns
    mfa_mechanism = var.human_step_up_mechanism
    principal_tag = var.human_step_up_principal_tag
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
  source   = "${local.kms_src}/kms-signing-access?ref=${local.kms_ref}"
  for_each = local.kms_keys

  key_arn  = module.signing_key[each.key].key_arn
  key_name = each.value.name

  github = try(each.value.github, null) == null ? null : {
    repo              = each.value.github.repo
    subjects          = each.value.github.subjects
    role_name         = each.value.github.role_name
    oidc_provider_arn = var.github_oidc_provider_arn
  }

  workload_role_arns = try(each.value.workload_role_arns, [])

  # Revocation without an apply against the state that issued the grant.
  retiring_principal_arn = var.grant_retiring_principal_arn

  # Prod's deployer has no CI role and no workload: the key policy's human path is the whole of
  # its access, which is deliberate rather than a forgotten input.
  accept_no_grantees = (
    length(try(each.value.workload_role_arns, [])) == 0 &&
    try(each.value.github, null) == null &&
    length(var.human_signer_role_arns) > 0
  )

  tags = { RegistryId = each.key }
}

# The key id and its derived address are not secret, so they ride the same SSM anchor tree the
# deploy already reads. Publishing the address lets a deploy assert the key it is about to sign
# with is the one the registry says it should be.
module "ssm" {
  source = "../modules/ssm-params"
  env    = var.env_name

  parameters = merge(
    {
      for id, k in module.signing_key : "keys/${id}/arn" => {
        description = "KMS signing key ARN for '${id}'. Set AWS_KMS_KEY_ID to this for forge --aws."
        value       = k.key_arn
      }
    },
    {
      for id, k in module.signing_key : "keys/${id}/address" => {
        description = "Ethereum address derived from the '${id}' KMS public key."
        value       = k.ethereum_address
      } if try(k.ethereum_address, null) != null
    },
  )
}
