variable "deployment_env_name" {
  description = "Logical env name (dev | staging | prod | sandbox). Selects the /oxide/<deployment-env>/shared/* handles this root reads."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "prod", "sandbox"], var.deployment_env_name)
    error_message = "deployment_env_name must be one of dev, staging, prod, sandbox."
  }
}

variable "resolver_gateway_image" {
  description = "Fully-qualified resolver-service image URI the gateway runs. The same image the svc-host watcher runs; OXIDE_RESOLVER_MODE selects the half, so the two can never skew. Pushed by the deploy before this root is applied."
  type        = string
}

variable "account_registry_address" {
  description = "Deployment-env AccountRegistry the gateway resolves against, from the 01-contracts step."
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

# The gateway reads its private key, store URL and cache URL by NAME and resolves the values at cold
# start, so none of them lands in function config or in state. The L1 RPC URL is the exception: the
# resolver only accepts it as a literal today, and it carries a provider API key, so this value is
# written into the function's environment and therefore into this root's state. Give resolver-service
# an OXIDE_RESOLVER_L1_RPC_URL_SECRET_ID and this variable disappears.
variable "l1_rpc_url" {
  description = "L1 RPC URL the gateway calls. Carries a provider API key: it lands in the function environment and in Terraform state."
  type        = string
  sensitive   = true
}

variable "memory_size_mb" {
  description = "Gateway function memory. 5307 MB buys 3 vCPUs, which is the proving budget one resolve needs."
  type        = number
  default     = 5307
}

variable "timeout_s" {
  description = "Gateway function timeout. 30s is the HTTP API's own ceiling — a longer value cannot be observed by a caller."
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

# ---------- Service host ----------

variable "enable_service_host" {
  description = "Whether this deployment env runs the shared off-chain service host (account-service + the resolver watcher). False where the profile stages no services."
  type        = bool
  default     = true
}
