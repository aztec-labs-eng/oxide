variable "env_name" {
  description = "Logical environment name declared in infra/environments.yaml."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "resolver_gateway_image" {
  description = "Resolver-service image URI used by the gateway and watcher."
  type        = string
}

variable "account_registry_address" {
  description = "Env AccountRegistry the gateway resolves against, from the registry-contracts step."
  type        = string
  validation {
    condition     = can(regex("^0x[0-9a-fA-F]{40}$", var.account_registry_address))
    error_message = "account_registry_address must be a 0x-prefixed 20-byte address."
  }
}

variable "deposit_tokens" {
  description = "Comma-separated deposit token addresses, derived from the chain id and the portal token by the deploy."
  type        = string
}

variable "l1_rpc_url" {
  description = "L1 RPC URL stored in function configuration and Terraform state."
  type        = string
  sensitive   = true
}

variable "memory_size_mb" {
  description = "Gateway function memory. 5307 MB buys 3 vCPUs, which is the proving budget one resolve needs."
  type        = number
  default     = 5307
}

variable "timeout_s" {
  description = "Gateway timeout, capped by the HTTP API's 30-second limit."
  type        = number
  default     = 30
  validation {
    condition     = var.timeout_s > 0 && var.timeout_s <= 30
    error_message = "timeout_s must be between 1 and 30 (the HTTP API integration ceiling)."
  }
}

variable "prover_threads" {
  description = "Prover threads per invocation. One per vCPU at the configured memory."
  type        = number
  default     = 3
}
