variable "aws_region" { type = string }
variable "aztec_node_url_parameter" {
  type = string
  validation {
    condition     = can(regex("^/[A-Za-z0-9/._-]+$", var.aztec_node_url_parameter)) && !strcontains(var.aztec_node_url_parameter, "..")
    error_message = "aztec_node_url_parameter must be an absolute SSM parameter name."
  }
}
variable "sdn_url_parameter" {
  type = string
  validation {
    condition     = can(regex("^/[A-Za-z0-9/._-]+$", var.sdn_url_parameter)) && !strcontains(var.sdn_url_parameter, "..")
    error_message = "sdn_url_parameter must be an absolute SSM parameter name."
  }
}
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "namestack_id" {
  type = string
  validation {
    # The namestack_id grammar of deployer/src/lib/unit_id.ts.
    condition     = can(regex("^[a-z]{1,4}-v[1-9][0-9]*$", var.namestack_id)) && length(var.namestack_id) <= 32
    error_message = "namestack_id must be 1-4 lowercase letters followed by -vN, at most 32 characters."
  }
}
variable "foundation_state_bucket" { type = string }
variable "zone_id" { type = string }
variable "public_domain" { type = string }
variable "origin_domain" { type = string }
variable "alarm_topic_arn" { type = string }
variable "image_digest" {
  type = string
  validation {
    condition     = can(regex("^sha256:[a-f0-9]{64}$", var.image_digest))
    error_message = "image_digest must be an immutable sha256 digest."
  }
}
variable "name_registry_address" { type = string }
variable "resolver_address" { type = string }
variable "sipa_factory_address" { type = string }
variable "operation_executor_address" { type = string }
variable "broadcaster_address" { type = string }
variable "deposit_subsidy_address" {
  type    = string
  default = null
}
variable "deposit_token_addresses" {
  type = list(string)
  validation {
    condition     = length(var.deposit_token_addresses) > 0 && alltrue([for a in var.deposit_token_addresses : can(regex("^0x[0-9a-fA-F]{40}$", a))])
    error_message = "At least one Ethereum deposit token address is required."
  }
}
variable "aztec_api_key_enabled" {
  type    = bool
  default = false
}
variable "db_schema" {
  type    = string
  default = "resolver"
  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.db_schema))
    error_message = "db_schema must be a lowercase SQL identifier."
  }
}
variable "gateway_memory_mb" {
  type    = number
  default = 4096
}
variable "gateway_timeout_seconds" {
  type = number
  # Must finish before the HTTP API integration timeout (api_integration_timeout_ms, default 29000).
  default = 28
  validation {
    condition     = var.gateway_timeout_seconds >= 1 && var.gateway_timeout_seconds <= 29
    error_message = "Gateway timeout must fit inside the HTTP API deadline."
  }
}
variable "gateway_reserved_concurrency" {
  type    = number
  default = 2
}
variable "gateway_prover_threads" {
  type    = number
  default = 2
}
variable "api_integration_timeout_ms" {
  type    = number
  default = 29000
  validation {
    condition     = var.api_integration_timeout_ms >= 50 && var.api_integration_timeout_ms <= 30000
    error_message = "HTTP API integration timeout must be 50-30000 ms."
  }
}
variable "api_burst_limit" {
  type    = number
  default = 50
}
variable "api_rate_limit" {
  type    = number
  default = 25
}
variable "waf_ip_rate_limit" {
  type    = number
  default = 1000
}
variable "requests_per_hour" {
  type    = number
  default = 100
}
variable "watcher_instance_type" {
  type    = string
  default = "t3.small"
}
variable "watcher_az_index" {
  type    = number
  default = 0
  validation {
    condition     = contains([0, 1], var.watcher_az_index)
    error_message = "watcher_az_index must be 0 or 1."
  }
}
variable "watcher_volume_size_gb" {
  type    = number
  default = 30
}
variable "watcher_log_scan_window" {
  type    = number
  default = 1000
}
variable "watcher_scan_floor_block" {
  type = number
  validation {
    condition     = var.watcher_scan_floor_block >= 0 && var.watcher_scan_floor_block == floor(var.watcher_scan_floor_block)
    error_message = "watcher_scan_floor_block must be a nonnegative integer."
  }
}
variable "watcher_poll_interval_ms" {
  type    = number
  default = 10000
}
variable "watcher_age_alarm_seconds" {
  type    = number
  default = 300
}
variable "watcher_scan_lag_alarm_blocks" {
  type    = number
  default = 1000
}
variable "db_connection_alarm_threshold" {
  type    = number
  default = 50
}
