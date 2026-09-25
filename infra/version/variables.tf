variable "deployment_env" {
  description = "Deployment env name. Selects the /oxide/<env>/shared/* handles this root reads."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.deployment_env))
    error_message = "deployment_env must be 2-31 lowercase letters, digits or hyphens."
  }
}

variable "account_id" {
  description = "AWS account the deployment env lives in. The provider refuses any other caller account."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "version_name" {
  description = "Version label. Names every per-version resource and the SSM scope."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.version_name))
    error_message = "version_name must be lowercase [a-z0-9-] and start with a letter (e.g. v4)."
  }
}

variable "instance_type" {
  description = "Enclave host EC2 type. Must support Nitro Enclaves; the launch template enables them."
  type        = string
}

variable "max_size" {
  description = "Fleet capacity ceiling. The floor stays outside Terraform: the approve-pcr0 phase raises it after the PCR0 approval."
  type        = number
  validation {
    condition     = var.max_size >= 1
    error_message = "max_size must be at least 1."
  }
}

variable "router_count" {
  description = "Fargate router tasks in front of the fleet."
  type        = number
  validation {
    condition     = var.router_count >= 1
    error_message = "router_count must be at least 1."
  }
}

variable "drain_grace_seconds" {
  description = "Seconds a terminating host keeps serving in-flight calls."
  type        = number
}

variable "deregister_settle_seconds" {
  description = "Seconds between the Cloud Map deregistration and the release of the termination hook."
  type        = number
}

variable "fee_juice_low_threshold" {
  description = "Fee-juice-low alarm floor for the version's L2 fee payer, in whole fee juice."
  type        = number
}

variable "https_required" {
  description = "Refuse a plan when the account publishes no complete HTTPS configuration (certificate, zone, domain)."
  type        = bool
}

variable "eif_s3_key" {
  description = "Object key of the version's EIF in the fleet artifact bucket."
  type        = string
}

variable "eif_sha256" {
  description = "SHA-256 of the EIF. The host boot agent checks it before it starts the enclave."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.eif_sha256))
    error_message = "eif_sha256 must be 64 lowercase hex characters."
  }
}

variable "bundle_s3_key" {
  description = "Object key of the boot bundle (fleet agents + systemd units) beside the EIF."
  type        = string
}

variable "proxy_image" {
  description = "Fully qualified tee-proxy image the host runs beside the enclave."
  type        = string
}

variable "router_image" {
  description = "Fully qualified tee-router image the Fargate service runs."
  type        = string
}

variable "registrar_image" {
  description = "Fully qualified tee-registrar image the registrar Lambda runs."
  type        = string
}

variable "l1_priority_fee_gwei" {
  description = "Optional L1 priority fee override for the registrar, in gwei. Empty leaves the registrar's default."
  type        = string
  default     = ""
}
