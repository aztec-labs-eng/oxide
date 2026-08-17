variable "env_name" {
  description = "Logical env name (dev | staging | prod). Selects the /oxide/<env>/shared/* handles this root reads."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "prod"], var.env_name)
    error_message = "env_name must be one of dev, staging, prod."
  }
}

variable "version_name" {
  description = "Version slot id (e.g. v4). Scopes the host's name tag and this root's state key."
  type        = string
  # Matches requireVersionLabel in cli_args.ts.
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.version_name))
    error_message = "version_name must be lowercase [a-z0-9-] starting with a letter (e.g. v4)."
  }
}
