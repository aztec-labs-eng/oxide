# Inputs for a signing-key registry. Identity values are account-level facts the org owns, not
# something a caller can derive; each is a placeholder until the target account has it.

variable "env_name" {
  description = "Logical env name (dev | staging | prod). Names the SSM tree the handles land in."
  type        = string
}

variable "account_id" {
  description = "Account the keys live in. Used for the wrapped tier's account-root ARN."
  type        = string
}

variable "keys_manifest_path" {
  description = "Path to the caller's keys/<env>.keys.yaml. Its absence is the per-env off switch — no manifest provisions nothing."
  type        = string
}

variable "ssm_key_prefix" {
  description = "Prefix under /oxide/<env>/ for the published handles, e.g. `keys` or `resolver/keys`. One prefix per layer is what keeps the layers' deploy roles apart."
  type        = string
}

variable "signer_name_prefix" {
  description = "Name prefix for the human-signer roles a manifest declares; the signer id is appended."
  type        = string
}

variable "oidc_provider_arn" {
  description = "The account's GitHub OIDC provider ARN, so a key can grant a workflow signing access."
  type        = string
}

variable "key_deletion_window_days" {
  description = <<-EOT
    Days a scheduled key deletion waits before AWS destroys it. 7 is the minimum AWS allows and the
    right answer for a disposable env; 30 is the default for anything holding an address that owns
    something. The upstream module marks every key `prevent_destroy`, so a teardown is
    `terraform state rm` then `aws kms schedule-key-deletion` by hand — see this module's README.
  EOT
  type        = number
  default     = 30
  validation {
    condition     = var.key_deletion_window_days >= 7 && var.key_deletion_window_days <= 30
    error_message = "key_deletion_window_days must be between 7 and 30 (AWS's own bounds)."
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
    How a human on the raw-ARN path proves step-up. Identity Center never populates
    aws:MultiFactorAuthPresent, so `iam-mfa` fails closed there. `principal-tag` reads an IdP-mapped
    session tag, which must be verified against the live tenant or it fails closed too. `none` emits no
    condition and is refused on A2 keys by the upstream module — correct where the human *is* the
    operator and the key is A1 or A4.
  EOT
  type        = string
  default     = "principal-tag"
  validation {
    condition     = contains(["iam-mfa", "principal-tag", "none"], var.key_step_up_mechanism)
    error_message = "key_step_up_mechanism must be iam-mfa, principal-tag or none. `assumed-role` is not selectable here — it is what a manifest's declared human_signers get."
  }
  validation {
    condition     = var.key_step_up_mechanism != "principal-tag" || var.key_step_up_principal_tag != null
    error_message = "key_step_up_mechanism = principal-tag requires key_step_up_principal_tag = { key, value }."
  }
}

variable "key_step_up_principal_tag" {
  description = <<-EOT
    The session tag the `principal-tag` mechanism asserts, as `{ key, value }` — both halves, because
    the condition is `aws:PrincipalTag/<key> == <value>` and a key with no value is not a condition.
    Required when key_step_up_mechanism is `principal-tag`, ignored otherwise. Verify the pair against
    the live Identity Center tenant first: a tag that is never emitted fails closed, and the human
    signing path silently stops working.
  EOT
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
