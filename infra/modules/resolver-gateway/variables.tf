variable "name" {
  description = "Short identifier for this gateway. The function, role, log group, and API are all named `oxide-<name>`."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "account_id" {
  description = "Account the gateway lives in. Used to construct the function ARN the API integrates with."
  type        = string
}

variable "region" {
  description = "Region the gateway lives in. Used to construct the function ARN and to scope the role's log/KMS statements."
  type        = string
}

variable "vpc_id" {
  description = "VPC the gateway's ENIs attach to."
  type        = string
}

variable "kms_key_arn" {
  description = "App CMK encrypting the runtime secrets the gateway reads at cold start."
  type        = string
}

variable "runtime_secret_arns" {
  description = "Secrets the gateway reads at cold start (resolver private key, store URL, cache URL)."
  type        = list(string)
}

variable "log_retention_days" {
  description = "CloudWatch retention for the gateway's log group."
  type        = number
  default     = 30
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic the module's gateway, watcher, funding, and sanctions-screening alarms notify. Empty disables notification (the alarms still evaluate)."
  type        = string
  default     = ""
}

variable "rate_limiter_alarm_threshold" {
  description = "Refused-resolve log lines in a 5-minute window that trip the rate-limiter-outage alarm."
  type        = number
  default     = 5
}

variable "failed_request_threshold" {
  description = "Resolver service or dependency failures in one evaluation window that make the alarm active."
  type        = number
}

variable "failed_request_window_minutes" {
  description = "Evaluation window in minutes for resolver service or dependency failures."
  type        = number
}

variable "watcher_stall_threshold_seconds" {
  description = "Age of the resolver watcher's last successful poll that indicates the deposit-to-name broadcast path is stalled."
  type        = number
  default     = 900
}

variable "watcher_telemetry_missing_minutes" {
  description = "Consecutive one-minute periods without a watcher age metric that make the alarm active."
  type        = number
}

variable "unswept_deposit_alarm_minutes" {
  description = "Minutes after funding that a broadcast SIPA may still hold its deposit before the unswept alarm is active."
  type        = number
  default     = 120
}

variable "unexecuted_withdrawal_alarm_minutes" {
  description = "Minutes a broadcast withdrawal may stay unsettled on L1 before its alarm is active. It includes the wait for a proven checkpoint."
  type        = number
  default     = 180
}

variable "unexecuted_swap_alarm_minutes" {
  description = "Minutes a swap-on-withdraw operation may stay unsettled on L1 before its alarm is active."
  type        = number
  default     = 240
}

variable "operation_monitor_stale_minutes" {
  description = "Minutes without a completed L1 operation monitor cycle before its alarm is active."
  type        = number
  default     = 15
}

variable "watcher_broadcast_failure_threshold" {
  description = "Watcher broadcast or screening failures in one evaluation window that make the alarm active."
  type        = number
}

variable "watcher_broadcast_failure_window_minutes" {
  description = "Evaluation window in minutes for watcher broadcast or screening failures."
  type        = number
}

variable "fee_juice_low_threshold" {
  description = "Resolver watcher Fee Juice balance below which SIPA broadcasts are at risk."
  type        = number
  default     = 10
}

variable "throttle_rate" {
  description = "Steady-state requests/sec admitted at the edge. Must satisfy Little's law against the reserved concurrency — the bootstrap asserts it."
  type        = number
  default     = 2
}

variable "throttle_burst" {
  description = "Burst allowance at the edge."
  type        = number
  default     = 50
}

variable "integration_timeout_ms" {
  description = "Per-request integration timeout. 30s is the HTTP API ceiling and the resolve budget."
  type        = number
  default     = 30000
  validation {
    condition     = var.integration_timeout_ms >= 1000 && var.integration_timeout_ms <= 30000
    error_message = "integration_timeout_ms must be between 1000 and 30000 (the HTTP API ceiling)."
  }
}

variable "geo_blocked_countries" {
  description = "ISO 3166-1 alpha-2 codes blocked at the CloudFront-scope WAF in front of the API Gateway."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for c in var.geo_blocked_countries : can(regex("^[A-Z]{2}$", c))])
    error_message = "each geo_blocked_countries entry must be a two-letter uppercase ISO 3166-1 alpha-2 code."
  }
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}

variable "deployment_env_name" {
  description = "Deployment env this gateway serves. Names the resolver dashboard and scopes its queries."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be a short lowercase slug."
  }
}
