variable "name" {
  description = "Short identifier for this gateway. The distribution, WAF and alarms are all named `oxide-<name>`."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "region" {
  description = "Region the dashboard widgets read their metrics from."
  type        = string
}

variable "log_retention_days" {
  description = "CloudWatch retention for the resolver service's log group."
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

variable "geo_blocked_countries" {
  description = "ISO 3166-1 alpha-2 codes blocked at the CloudFront-scope WAF in front of the service host."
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

variable "origin_domain" {
  description = "DNS name CloudFront forwards to: the public DNS of the service host's Elastic IP. A name rather than an address, because CloudFront custom origins require one."
  type        = string
}

variable "origin_http_port" {
  description = "TCP port CloudFront connects to on the origin over plain HTTP. Must match the resolver's listen port and the port the host SG opens to CloudFront origin ranges."
  type        = number
}
