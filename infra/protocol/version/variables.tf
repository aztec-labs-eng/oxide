
variable "env_name" {
  description = "Logical environment name declared in infra/environments.yaml. Selects the /oxide/<env>/shared/* handles this root reads."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "version_name" {
  description = "Version identifier used in resource names and SSM paths."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.version_name))
    error_message = "version_name must be lowercase [a-z0-9-] starting with a letter (e.g. v4)."
  }
}


variable "instance_type" {
  description = "Enclave host EC2 type. Must be a Nitro Enclaves-capable type; the launch template enables enclaves."
  type        = string
}

variable "max_size" {
  description = "Fleet capacity ceiling."
  type        = number
  validation {
    condition     = var.max_size >= 1
    error_message = "max_size must be at least 1."
  }
}

variable "min_capacity" {
  description = "Post-launch capacity floor and alarm threshold."
  type        = number
  validation {
    condition     = var.min_capacity >= 1
    error_message = "min_capacity must be at least 1."
  }
}

variable "router_count" {
  description = "Fargate router tasks fronting the fleet."
  type        = number
  validation {
    condition     = var.router_count >= 1
    error_message = "router_count must be at least 1."
  }
}

variable "drain_grace_seconds" {
  description = "Grace period for in-flight calls to terminating hosts."
  type        = number
}

variable "deregister_settle_seconds" {
  description = "Delay after deregistration before releasing termination."
  type        = number
}

variable "fee_juice_low_threshold" {
  description = "Fee-juice-low alarm floor for the version's L2 fee payer, in whole fee juice."
  type        = number
}


variable "eif_s3_key" {
  description = "Version EIF object key in the fleet artifact bucket."
  type        = string
}

variable "eif_sha256" {
  description = "SHA-256 of the EIF, checked by the host boot agent before the enclave is started."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.eif_sha256))
    error_message = "eif_sha256 must be 64 lowercase hex characters."
  }
}

variable "bundle_s3_key" {
  description = "Key of the boot bundle (fleet agents + systemd units) staged beside the EIF."
  type        = string
}

variable "proxy_image" {
  description = "Fully-qualified tee-proxy image URI the host runs alongside the enclave."
  type        = string
}

variable "router_image" {
  description = "Fully-qualified tee-router image URI the Fargate service runs."
  type        = string
}

variable "registrar_image" {
  description = "Fully-qualified tee-registrar image URI the registrar Lambda runs."
  type        = string
}
