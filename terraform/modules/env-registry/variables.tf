variable "envs" {
  description = <<-EOT
    Map of env name → declarative tuple. Every entry MUST be one of:
      local | dev | staging | prod
    so downstream consumers can iterate over a closed enum.

    `account_id` is "local" for the `local` env. `l1.chain_id` is 31337 for local
    (anvil), 11155111 for sepolia, 1 for mainnet. `l2.rollup_version` is the
    Aztec rollupVersion the bridge is bound to (see DESIGN.md §3.x).
  EOT
  type = map(object({
    account_id = string
    aws_region = string
    l1 = object({
      chain_id    = number
      rpc_url     = optional(string, "")
      portal_addr = optional(string, "")
    })
    l2 = object({
      chain_id         = number
      rollup_version   = optional(string, "")
      l2_token_address = optional(string, "")
    })
  }))

  validation {
    condition = alltrue([
      for k, _ in var.envs : contains(["local", "dev", "staging", "prod"], k)
    ])
    error_message = "env keys must be one of local | dev | staging | prod."
  }
}

variable "schema_version" {
  description = "Schema version embedded in the JSON. Bump when the shape changes so consumers can fail loud."
  type        = string
  default     = "1"
}
