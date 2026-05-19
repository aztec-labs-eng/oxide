variable "repositories" {
  description = <<-EOT
    Map of repository name → spec. Repository name is the literal ECR repo
    name (no automatic `oxide-` prefix — the consumer chooses the namespace).
    Each spec must include a one-line `description`; `tags` are merged with
    module-level tags.
  EOT
  type = map(object({
    description = string
    tags        = optional(map(string), {})
  }))
  validation {
    condition = alltrue([
      for name, _ in var.repositories : can(regex("^[a-z][a-z0-9/_-]{1,254}$", name))
    ])
    error_message = "Repository names must be lowercase, start with a letter, and use only [a-z0-9/_-]."
  }
  validation {
    condition = alltrue([
      for _, spec in var.repositories : length(spec.description) > 0
    ])
    error_message = "Every repository must have a non-empty description."
  }
  validation {
    # AWS resource tag values allow letters / digits / spaces / + - = . _ : / @.
    # The module copies `description` into the `oxide:purpose` tag value, so any
    # other character (semicolon, em-dash, smart quotes…) trips
    # InvalidTagParameterException at apply time. Catch it at plan time instead.
    condition = alltrue([
      for _, spec in var.repositories : can(regex("^[A-Za-z0-9 +=._:/@-]+$", spec.description))
    ])
    error_message = "Repository descriptions must contain only [A-Za-z0-9 +=._:/@-] (AWS tag-value allowed set)."
  }
}

variable "kms_key_arn" {
  description = "KMS key ARN for encryption-at-rest. Default empty = AWS-managed alias/aws/ecr. Set a CMK ARN for envs that require per-tenant key isolation."
  type        = string
  default     = ""
}

variable "untagged_retention_days" {
  description = "Untagged images older than this are deleted by the lifecycle policy. Tagged images are retained indefinitely."
  type        = number
  default     = 14
  validation {
    condition     = var.untagged_retention_days >= 1 && var.untagged_retention_days <= 365
    error_message = "untagged_retention_days must be between 1 and 365."
  }
}

variable "force_delete" {
  description = "Allow `terraform destroy` to delete a repo that still contains images. Default false — destroy requires manual cleanup so an accidental destroy can't nuke production artifacts."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Tags applied to every repository. Merged with per-repo tags."
  type        = map(string)
  default     = {}
}
