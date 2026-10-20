variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "operator_id" {
  type = string
  validation {
    # The operator_id grammar of deployer/src/lib/unit_id.ts.
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$", var.operator_id)) && length(var.operator_id) <= 32
    error_message = "operator_id must be a lowercase DNS label, at most 32 characters."
  }
}
variable "db_name" {
  type    = string
  default = "resolver"
}
variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}
variable "db_engine_version" {
  type    = string
  default = "17.11"
}
variable "db_allocated_storage_gb" {
  type    = number
  default = 20
}
variable "valkey_node_type" {
  type    = string
  default = "cache.t4g.micro"
}
variable "valkey_engine_version" {
  type    = string
  default = "8.2"
}
variable "bootstrap_enabled" {
  type    = bool
  default = false
}
variable "bootstrap_instance_type" {
  type    = string
  default = "t3.micro"
}
variable "log_retention_days" {
  type    = number
  default = 30
}
variable "zone_id" { type = string }
variable "public_domain" { type = string }
variable "origin_domain" { type = string }
variable "alarm_topic_arn" { type = string }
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
variable "watcher_age_alarm_seconds" {
  type    = number
  default = 300
}
variable "watcher_scan_lag_alarm_blocks" {
  type    = number
  default = 1000
}
variable "funded_oldest_age_alarm_seconds" {
  type    = number
  default = 3600
}
variable "db_connection_alarm_threshold" {
  type    = number
  default = 50
}
