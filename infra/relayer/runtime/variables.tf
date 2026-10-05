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
variable "catalog_bucket" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{2,62}$", var.catalog_bucket))
    error_message = "catalog_bucket must be an S3 bucket name."
  }
}
variable "catalog_prefix" {
  type = string
  validation {
    condition     = can(regex("^[A-Za-z0-9/._-]+/$", var.catalog_prefix)) && !strcontains(var.catalog_prefix, "..")
    error_message = "catalog_prefix must be a safe S3 key prefix ending in /."
  }
}
variable "aztec_node_url_parameter" {
  type = string
  validation {
    condition     = can(regex("^/[A-Za-z0-9/._-]+$", var.aztec_node_url_parameter)) && !strcontains(var.aztec_node_url_parameter, "..")
    error_message = "aztec_node_url_parameter must be an absolute SSM parameter name."
  }
}
variable "catalog_kms_key_arn" {
  type = string
  validation {
    condition     = startswith(var.catalog_kms_key_arn, "arn:aws:kms:")
    error_message = "catalog_kms_key_arn must be a KMS key ARN."
  }
}
variable "receipts" {
  description = "Content-addressed bridge, channel, and fleet catalog references the relayer serves."
  type = object({
    bridge  = object({ path = string, sha256 = string })
    channel = object({ path = string, sha256 = string })
    fleet   = object({ path = string, sha256 = string })
  })
  validation {
    condition = alltrue([for ref in values(var.receipts) :
      startswith(ref.path, "${var.catalog_prefix}deployments/") &&
    can(regex("^[a-f0-9]{64}$", ref.sha256)) && endswith(ref.path, "/${ref.sha256}.json")])
    error_message = "Each receipt must be a content-addressed catalog reference."
  }
}
variable "deployment_env_manifest_url" {
  description = "Optional public v4 manifest; the relayer also watches its other L1-operation deployments on the same rollup."
  type        = string
  default     = null
  validation {
    condition     = var.deployment_env_manifest_url == null ? true : can(regex("^https://[^/@?#]+($|/)", var.deployment_env_manifest_url)) && !can(regex("@", var.deployment_env_manifest_url))
    error_message = "The deployment manifest URL must use HTTPS and contain no credentials."
  }
}
variable "portal_address" {
  type = string
  validation {
    condition     = can(regex("^0x[0-9a-fA-F]{40}$", var.portal_address))
    error_message = "portal_address must be a 20-byte Ethereum address."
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
variable "payout_token" {
  description = "L1 token the relayer accepts operation payouts in: the bridge's environment token (DAI for a Sky bridge)."
  type        = string
  validation {
    condition     = can(regex("^0x[0-9a-f]{40}$", var.payout_token))
    error_message = "payout_token must be a lowercase 0x address."
  }
}
variable "allow_unprofitable" {
  description = "Dev only: execute L1 operations whose payout is below gas cost."
  type        = bool
  default     = false
}
variable "submission_enabled" {
  type    = bool
  default = false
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
