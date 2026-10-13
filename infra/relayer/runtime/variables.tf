variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "relayer_id" {
  type = string
  validation {
    # The relayer_id grammar of deployer/src/lib/unit_id.ts.
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$", var.relayer_id)) && length(var.relayer_id) <= 32
    error_message = "relayer_id must be a lowercase DNS label, at most 32 characters."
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
variable "aztec_node_url_parameter" {
  type = string
  validation {
    condition     = can(regex("^/[A-Za-z0-9/._-]+$", var.aztec_node_url_parameter)) && !strcontains(var.aztec_node_url_parameter, "..")
    error_message = "aztec_node_url_parameter must be an absolute SSM parameter name."
  }
}
variable "major_version" {
  type = string
  validation {
    condition     = can(regex("^(0|[1-9][0-9]*)$", var.major_version))
    error_message = "major_version must be a decimal integer."
  }
}
variable "rollup_version" {
  type = string
  validation {
    condition     = can(regex("^(0|[1-9][0-9]*)$", var.rollup_version))
    error_message = "rollup_version must be a decimal integer."
  }
}
variable "manifest_url" {
  type = string
  validation {
    condition     = can(regex("^https://[^/@?#]+($|/)", var.manifest_url)) && !strcontains(var.manifest_url, "@")
    error_message = "manifest_url must be credential-free HTTPS."
  }
}
variable "portal" {
  type = string
  validation {
    condition     = can(regex("^0x[0-9a-fA-F]{40}$", var.portal))
    error_message = "portal must be a 20-byte Ethereum address."
  }
}
variable "policy" {
  type = object({
    payoutTokens   = optional(list(string))
    excludePortals = optional(list(string))
  })
  default = {}
  validation {
    condition = alltrue(concat(
      [for address in coalesce(var.policy.payoutTokens, []) : can(regex("^0x[0-9a-fA-F]{40}$", address))],
      [for address in coalesce(var.policy.excludePortals, []) : can(regex("^0x[0-9a-fA-F]{40}$", address))]
    ))
    error_message = "Policy entries must be Ethereum addresses."
  }
}
variable "served_portals" {
  description = "The Portals the manifest and policy select at deploy time. The host probe checks only their cursors."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for address in var.served_portals : can(regex("^0x[0-9a-fA-F]{40}$", address))])
    error_message = "served_portals entries must be Ethereum addresses."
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
  type    = number
  default = 100
  validation {
    condition     = var.volume_size_gb >= 20 && var.volume_size_gb == floor(var.volume_size_gb)
    error_message = "volume_size_gb must be an integer of at least 20."
  }
}
variable "root_volume_size_gb" {
  type    = number
  default = 40
  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb == floor(var.root_volume_size_gb)
    error_message = "root_volume_size_gb must be an integer of at least 30."
  }
}
variable "allow_unprofitable" {
  description = "Dev only: execute L1 operations whose payout is below gas cost."
  type        = bool
  default     = false
}
variable "alarm_topic_arn" {
  type    = string
  default = null
}
variable "cursor_age_alarm_seconds" {
  type    = number
  default = 600
  validation {
    condition     = var.cursor_age_alarm_seconds >= 120
    error_message = "cursor_age_alarm_seconds must be at least 120."
  }
}
variable "disk_free_alarm_gb" {
  type    = number
  default = 10
  validation {
    condition     = var.disk_free_alarm_gb > 0
    error_message = "disk_free_alarm_gb must be positive."
  }
}
