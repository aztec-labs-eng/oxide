variable "resource_prefix" {
  type        = string
  description = "Prefix of this registry's existing resources. Keep it after deployment."
  default     = "oxide"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.resource_prefix))
    error_message = "resource_prefix must start with a lowercase letter and contain only lowercase letters, digits and hyphens."
  }
}

variable "publisher_enabled" {
  type        = bool
  description = "Whether this registry accepts new publications through GitHub Actions."
  default     = true
}

variable "account_id" {
  type        = string
  description = "Existing AWS account that owns the public TEE artifact registry."

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "aws_region" {
  type        = string
  description = "Region for the public registry bucket."

  validation {
    condition     = can(regex("^[a-z]{2}-[a-z]+-[0-9]$", var.aws_region))
    error_message = "aws_region must be an AWS region name."
  }
}

variable "source_environments" {
  type        = set(string)
  description = "GitHub deployment environments permitted to publish reviewed host releases."

  validation {
    condition = length(var.source_environments) > 0 && alltrue([
      for environment in var.source_environments : can(regex("^[a-z][a-z0-9-]*$", environment))
    ])
    error_message = "source_environments must contain lowercase deployment environment names."
  }
}

variable "allowed_refs" {
  type        = set(string)
  description = "Git refs permitted to invoke the public publisher."
  default     = ["refs/heads/main"]

  validation {
    condition     = length(var.allowed_refs) > 0 && alltrue([for ref in var.allowed_refs : startswith(ref, "refs/")])
    error_message = "allowed_refs must contain full Git refs."
  }
}
