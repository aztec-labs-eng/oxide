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

variable "thumbprints" {
  description = "TLS thumbprints for the GitHub Actions OIDC provider. The provider validates these at registration; AWS now treats them as informational only (it uses CA chain validation) but we keep them up to date as belt-and-braces."
  type        = list(string)
  # Two known good thumbprints rotated by GitHub. Refresh from the AWS docs if a connection fails.
  default = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}

variable "roles" {
  description = <<-EOT
    Map of pipeline-role-name → trust spec. Each entry produces one IAM role assumable
    by GitHub Actions runs that match the given subject filters.

    Keys are role *suffixes*; the actual role name is `oxide-<role_key>` to make grep-by-prefix easy.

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
    subject_patterns    = list(string)
    description         = optional(string, "")
    managed_policy_arns = optional(list(string), [])
    inline_policies     = optional(map(string), {})
    max_session_seconds = optional(number, 3600)
  }))
  default = {}
}
