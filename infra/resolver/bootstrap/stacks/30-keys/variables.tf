# What `bootstrap/envs/<env>.tfvars` sets for this root. Each is passed straight through to
# `modules/key-registry`, whose variables.tf carries the constraint on each one. Every identity value
# is an account-level fact the org owns, and a placeholder until the target account has it.

variable "env_name" {
  description = "Logical env name (dev | staging | prod). Selects keys/<name>.keys.yaml; the absence of a manifest is the per-env off switch."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "prod"], var.env_name)
    error_message = "env_name must be one of dev, staging, prod."
  }
}

variable "key_provisioning_role_arn" {
  description = "The role Terraform assumes here, and the only principal permitted to issue a grant carrying kms:Sign."
  type        = string
  default     = null
}

variable "key_admin_role_arns" {
  description = "Roles permitted to administer signing keys. An administrator can grant itself use of the key, so keep this list short."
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
  description = "How a human on the raw-ARN path proves step-up: `iam-mfa`, `principal-tag`, or `none`."
  type        = string
  default     = "principal-tag"
}

variable "key_step_up_principal_tag" {
  description = "The `{ key, value }` session tag the `principal-tag` mechanism asserts. Required only with that mechanism."
  type = object({
    key   = string
    value = string
  })
  default = null
}

variable "grant_retiring_principal_arn" {
  description = "Principal permitted to retire a signing grant, so revocation needs no apply."
  type        = string
  default     = null
}

# A disposable env takes AWS's 7-day minimum on a scheduled key deletion instead of 30. It is the
# only thing `ephemeral` decides here — the keys are never destroyed by an apply either way.
variable "ephemeral" {
  description = "Whether this env is disposable. Shortens the key deletion window to AWS's 7-day minimum."
  type        = bool
  default     = false
}

# Declared, not used: every stack shares one per-env tfvars file, so each declares the settings the
# others need or Terraform warns on them at every plan.
variable "svc_host_instance_type" {
  type    = string
  default = "t3.2xlarge"
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = []
}
variable "resolver_gateway_reserved_concurrency" {
  type    = number
  default = 60
}
variable "resolver_api_throttle_rate" {
  type    = number
  default = 2
}
variable "resolver_api_throttle_burst" {
  type    = number
  default = 50
}
