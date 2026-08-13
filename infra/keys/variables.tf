# Inputs for the signing-key registry. Identity values are account-level facts the org owns, not
# something this root can derive; each is a placeholder until the target account has it.

variable "deployment_env_name" {
  description = "Logical env name (dev | staging | prod | sandbox). Selects keys/<name>.keys.yaml; the absence of a manifest is the per-env off switch."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "prod", "sandbox"], var.deployment_env_name)
    error_message = "deployment_env_name must be one of dev, staging, prod, sandbox."
  }
}

variable "key_provisioning_role_arn" {
  description = <<-EOT
    The role Terraform assumes in this account, and the only principal permitted to issue a grant
    carrying kms:Sign. Must retain kms:PutKeyPolicy — AWS's lockout safety check requires the
    principal calling it to be able to call it again.
  EOT
  type        = string
  default     = null
}

variable "key_admin_role_arns" {
  description = <<-EOT
    Roles permitted to administer signing keys; every other principal in the account is denied
    those actions by the key policy. An administrator can grant itself use of the key, so keep
    this list short.
  EOT
  type        = list(string)
  default     = []
}

variable "organization_id" {
  description = "Organization id for the key policy's PrincipalOrgID condition. Null omits it."
  type        = string
  default     = null
}

variable "human_signer_role_arns" {
  description = "Raw SSO role ARNs for the human path on non-A2 keys. A2 keys take declared signer ids instead."
  type        = list(string)
  default     = []
}

variable "key_step_up_mechanism" {
  description = <<-EOT
    How a human on the raw-ARN path proves step-up: `iam-mfa`, `principal-tag`, or `none`. Identity
    Center never populates aws:MultiFactorAuthPresent, so `iam-mfa` fails closed there —
    `principal-tag` reads an IdP-mapped session tag instead, unverified against the live tenant.
  EOT
  type        = string
  default     = "principal-tag"
}

variable "key_step_up_principal_tag" {
  description = "Session-tag key read by the `principal-tag` mechanism."
  type        = string
  default     = "AuthNMethod"
}

variable "grant_retiring_principal_arn" {
  description = "Principal permitted to retire a signing grant, so revocation needs no apply."
  type        = string
  default     = null
}
