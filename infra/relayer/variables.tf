variable "env_name" {
  description = "Logical environment name declared in infra/environments.yaml. Selects the /oxide/<env>/shared/* handles this root reads."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "version_name" {
  description = "Version identifier used in the host tag and state key."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.version_name))
    error_message = "version_name must be lowercase [a-z0-9-] starting with a letter (e.g. v4)."
  }
}
