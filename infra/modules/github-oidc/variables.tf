variable "account_id" {
  description = "12-digit AWS account ID this provider lives in. Passed through to role ARNs and asserted at plan time."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

# tflint-ignore: terraform_unused_declarations
variable "github_owner" {
  description = "GitHub org or user that owns the repo. For oxide this is aztec-labs-eng. Currently informational — subject_patterns embed the owner directly; the var is kept for future precondition validation that subject_patterns match this owner."
  type        = string
  default     = "aztec-labs-eng"
}

# tflint-ignore: terraform_unused_declarations
variable "github_repo" {
  description = "Repo name (without owner). Used as the `repo:OWNER/REPO:...` prefix in the OIDC sub claim. Currently informational — see github_owner."
  type        = string
  default     = "oxide"
}

variable "provider_arn" {
  description = <<-EOT
    ARN of the account's GitHub Actions OIDC provider (an account singleton this module never
    creates — account-level provisioning happens outside oxide-infra). The roles trust this ARN.
    Never `terraform import` a provider owned by another stack — passing the ARN keeps a destroy of
    this root from ever taking it down.
  EOT
  type        = string
  validation {
    condition     = can(regex(":oidc-provider/token\\.actions\\.githubusercontent\\.com$", var.provider_arn))
    error_message = "provider_arn must be the token.actions.githubusercontent.com OIDC provider ARN."
  }
}

variable "roles" {
  description = <<-EOT
    Map of pipeline-role-name → trust spec. Each entry produces one IAM role assumable
    by GitHub Actions runs that match the given subject filters.

    Keys are role *suffixes*; the actual role name is `oxide-<role_key>` to make grep-by-prefix easy.
    IAM role names are account-global, so a key must embed the environment name (e.g.
    `deploy-staging`) — two environments in one account otherwise fight over one role.

    `subject_patterns` is a list of glob-style strings matched against the OIDC `sub` claim
    (StringLike). Use one of:
      - "repo:OWNER/REPO:ref:refs/heads/BRANCH"
      - "repo:OWNER/REPO:ref:refs/tags/TAG"
      - "repo:OWNER/REPO:pull_request"
      - "repo:OWNER/REPO:environment:NAME"
      - "repo:OWNER/REPO:workflow:WORKFLOW.yml@refs/heads/BRANCH"

    Never use a bare wildcard `repo:OWNER/REPO:*` — it lets PRs from forks assume the role.

    `managed_policy_arns` and `inline_policies` shape what the role can do. Default
    `managed_policy_arns = []` produces a role with no permissions; you must set
    something for it to be useful.
  EOT
  type = map(object({
    subject_patterns     = list(string)
    description          = optional(string, "")
    managed_policy_arns  = optional(list(string), [])
    inline_policies      = optional(map(string), {})
    max_session_seconds  = optional(number, 3600)
    permissions_boundary = optional(string, null)
  }))
  default = {}
}
