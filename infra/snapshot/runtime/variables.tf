variable "aws_region" {
  description = "CloudFront takes only us-east-1 certificates, and the ALB shares the account's wildcard certificate."
  type        = string
  validation {
    condition     = var.aws_region == "us-east-1"
    error_message = "aws_region must be us-east-1, the region of the oxide.zk.money wildcard certificates."
  }
}
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "rollup_version" {
  description = "The v5 rollup this host serves, for example 4248422647 (mainnet) or 1821665230 (Sepolia)."
  type        = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,9}$", var.rollup_version))
    error_message = "rollup_version must be a decimal integer."
  }
}
variable "foundation_state_bucket" { type = string }
variable "foundation_state_key" { type = string }
variable "image_digest" {
  type = string
  validation {
    condition     = can(regex("^sha256:[a-f0-9]{64}$", var.image_digest))
    error_message = "image_digest must be an immutable sha256 digest."
  }
}
variable "archive_key" {
  description = "Object key of the verified snapshot archive in the foundation's archive bucket."
  type        = string
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9/._-]*\\.tar(\\.zst|\\.gz)?$", var.archive_key)) && !strcontains(var.archive_key, "..")
    error_message = "archive_key must be a relative .tar, .tar.zst or .tar.gz object key."
  }
}
variable "archive_sha256" {
  type = string
  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.archive_sha256))
    error_message = "archive_sha256 must be 64 lowercase hex characters."
  }
}
variable "pinned_block" {
  description = "The snapshot's pinned block, which aztec_getBlockNumber must return."
  type        = number
  validation {
    condition     = var.pinned_block > 0 && var.pinned_block == floor(var.pinned_block)
    error_message = "pinned_block must be a positive integer."
  }
}
variable "dns_parameter_prefix" {
  description = "SSM prefix of the account's zone and wildcard certificate (aws/accounts/<account>/ssm.tf)."
  type        = string
  validation {
    condition     = contains(["/oxide/prod/shared/fleet", "/oxide/staging/shared/fleet"], var.dns_parameter_prefix)
    error_message = "dns_parameter_prefix must be /oxide/prod/shared/fleet or /oxide/staging/shared/fleet."
  }
}
variable "host_label" {
  description = "DNS label of the public endpoint under the account's domain."
  type        = string
  default     = "v5-snapshot"
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$", var.host_label))
    error_message = "host_label must be a lowercase DNS label of at most 42 characters."
  }
}
variable "waf_ip_rate_limit" {
  description = "Requests from one IP address in 5 minutes before the edge blocks it."
  type        = number
  default     = 10000
  validation {
    condition     = var.waf_ip_rate_limit >= 100
    error_message = "waf_ip_rate_limit must be at least 100."
  }
}
variable "max_body_bytes" {
  description = "Largest request body the edge accepts. The edge inspects at most 64 KiB."
  type        = number
  default     = 65536
  validation {
    condition     = var.max_body_bytes >= 1024 && var.max_body_bytes <= 65536
    error_message = "max_body_bytes must be between 1024 and 65536."
  }
}
variable "instance_type" {
  type    = string
  default = "t3.large"
}
variable "host_az_index" {
  type    = number
  default = 0
  validation {
    condition     = contains([0, 1], var.host_az_index)
    error_message = "host_az_index must be 0 or 1."
  }
}
variable "volume_size_gb" {
  description = "Holds the serving snapshot, the downloaded archive and the new snapshot at the same time during a restore. The mainnet snapshot is 4.6 GB with world_state/."
  type        = number
  default     = 50
  validation {
    condition     = var.volume_size_gb >= 20 && var.volume_size_gb == floor(var.volume_size_gb)
    error_message = "volume_size_gb must be an integer of at least 20."
  }
}
variable "root_volume_size_gb" {
  type    = number
  default = 30
  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb == floor(var.root_volume_size_gb)
    error_message = "root_volume_size_gb must be an integer of at least 30."
  }
}
variable "alarm_topic_arn" {
  type    = string
  default = null
}
variable "disk_free_alarm_gb" {
  type    = number
  default = 5
  validation {
    condition     = var.disk_free_alarm_gb > 0
    error_message = "disk_free_alarm_gb must be positive."
  }
}
variable "target_5xx_alarm_count" {
  description = "Server errors from the service in 5 minutes before the alarm fires."
  type        = number
  default     = 10
}
variable "waf_ip_rate_alarm_count" {
  description = "Requests blocked by the ip-rate rule in 5 minutes before the alarm fires. One abusive client can trip the rule, so the default is above a single burst."
  type        = number
  default     = 100
}
variable "waf_common_alarm_count" {
  description = "Requests blocked by the aws-common rule group in 5 minutes before the alarm fires. Internet scanners cause a steady low count."
  type        = number
  default     = 25
}
variable "cloudfront_5xx_alarm_minutes" {
  description = "Minutes with a CloudFront 5xx response, out of the last 15, before the alarm fires. One user whose reads time out gives about one each minute. A deploy restart gives one or two."
  type        = number
  default     = 3
}
variable "elb_5xx_alarm_count" {
  description = "5xx responses that the ALB generates in 5 minutes, in 2 periods in a row, before the alarm fires."
  type        = number
  default     = 5
}
