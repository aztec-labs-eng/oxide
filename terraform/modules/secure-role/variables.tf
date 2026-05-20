variable "name" {
  description = "Role key. The actual role name is `oxide-<name>` for grep-friendly discovery."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-32 chars (letters/digits/hyphen)."
  }
}

variable "description" {
  description = "Human-readable role description. Required — shows up in CloudTrail and the SSO portal."
  type        = string
  validation {
    condition     = length(var.description) > 0
    error_message = "description must not be empty."
  }
}

variable "trust_policy_json" {
  description = "JSON-encoded trust policy. Use `data.aws_iam_policy_document` in the consumer and pass its `.json` here."
  type        = string
  validation {
    condition     = can(jsondecode(var.trust_policy_json))
    error_message = "trust_policy_json must be valid JSON."
  }
}

variable "inline_policies" {
  description = <<-EOT
    Map of policy-name → JSON-encoded policy document. Each statement is
    validated at plan time:
      - No wildcard actions (`*` or `service:*`) unless statement Sid is
        `OxideAllowWildcardAction`.
      - No wildcard resources (`*`) under the same escape hatch.
      - Every statement must have a Condition block unless statement Sid is
        `OxideAllowMissingCondition`.
    The Sid escape hatches force a code comment that documents *why* the
    relaxation is acceptable.
  EOT
  type        = map(string)
  default     = {}
}

variable "managed_policy_arns" {
  description = "List of AWS-managed or customer-managed policy ARNs to attach. Prefer customer-managed."
  type        = list(string)
  default     = []
}

variable "max_session_seconds" {
  description = "Maximum session duration in seconds. Default 3600 (1h)."
  type        = number
  default     = 3600
  validation {
    condition     = var.max_session_seconds >= 3600 && var.max_session_seconds <= 43200
    error_message = "max_session_seconds must be between 3600 (1h) and 43200 (12h)."
  }
}

variable "tags" {
  description = "Tags to apply to the role."
  type        = map(string)
  default     = {}
}
