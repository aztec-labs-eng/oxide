variable "account_id" {
  description = "AWS account this env's keys live in. Enforced by the provider's allowed_account_ids."
  type        = string
}

variable "env_name" {
  description = "dev | staging | prod. Selects envs/<env>.keys.yaml and prefixes the SSM anchors."
  type        = string

  validation {
    condition     = contains(["dev", "staging", "prod"], var.env_name)
    error_message = "env_name must be dev, staging or prod."
  }
}

variable "region" {
  description = "AWS region."
  type        = string
  default     = "us-east-1"
}

variable "github_oidc_provider_arn" {
  description = "ARN of the account's GitHub Actions OIDC provider, from the bootstrap root's output."
  type        = string
}

variable "human_signer_role_arns" {
  description = <<-EOT
    SSO permission-set role ARNs allowed to sign. The shared module emits an AllowSignByHumans
    statement for these, carrying the step-up condition named by human_step_up_mechanism.

    Applied to A2 keys everywhere and to every key on prod, because prod deploys run from a laptop
    rather than CI. Empty means no human path at all.
  EOT
  type        = list(string)
  default     = []
}

variable "human_step_up_mechanism" {
  description = <<-EOT
    How a human proves step-up authentication: `iam-mfa`, `principal-tag`, or `none`.

    Our SSO is IAM Identity Center, and AWS does not populate aws:MultiFactorAuthPresent for
    Identity Center principals — `iam-mfa` emits a statement that never matches, so the human path
    fails closed. `principal-tag` reads an attribute mapped from the IdP onto a session tag, which
    is the documented Identity Center route.

    UNVERIFIED against the live tenant. Confirm the attribute is actually set before a key that
    matters depends on it; a tag that is never populated also fails closed.
  EOT
  type        = string
  default     = "principal-tag"

  validation {
    condition     = contains(["iam-mfa", "principal-tag", "none"], var.human_step_up_mechanism)
    error_message = "human_step_up_mechanism must be iam-mfa, principal-tag or none."
  }
}

variable "human_step_up_principal_tag" {
  description = "Session tag proving step-up authentication, when the mechanism is principal-tag."
  type        = object({ key = string, value = string })
  default     = { key = "authnContext", value = "mfa" }
}

variable "provisioning_role_arn" {
  description = <<-EOT
    The role Terraform assumes in this account. The only principal permitted to issue a grant that
    carries Sign, so signing authority is conferred through a reviewed plan and not by hand.

    It must retain kms:PutKeyPolicy: AWS's lockout safety check requires the principal calling
    PutKeyPolicy to be able to call it again.
  EOT
  type        = string
}

variable "key_admin_role_arns" {
  description = <<-EOT
    Roles permitted to administer signing keys here — policy changes, grants, deletion scheduling,
    material import. Every other principal in the account is denied those actions by the key policy.

    This is the list of people who could become signers if they chose to; AWS documents that a key
    administrator can grant itself use of the key. Keep it short.
  EOT
  type        = list(string)
  default     = []
}

variable "organization_id" {
  description = "AWS Organizations id. When set, kms:Sign is denied outside the organization, containing the grant path."
  type        = string
  default     = null
}

variable "grant_retiring_principal_arn" {
  description = "Principal permitted to retire signing grants, i.e. revoke access during an incident without an apply."
  type        = string
  default     = null
}
