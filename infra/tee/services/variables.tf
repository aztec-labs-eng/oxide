variable "aws_region" {
  type    = string
  default = "eu-west-2"
}
variable "fleet_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.fleet_id))
    error_message = "fleet_id must be 2-16 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit."
  }
}
variable "platform_state_bucket" { type = string }
variable "router_image" {
  type = string
  validation {
    condition     = can(regex("@sha256:[a-f0-9]{64}$", var.router_image))
    error_message = "router_image must be an immutable image digest."
  }
}
variable "registrar_image" {
  type = string
  validation {
    condition     = can(regex("@sha256:[a-f0-9]{64}$", var.registrar_image))
    error_message = "registrar_image must be an immutable image digest."
  }
}
variable "router_version" { type = string }
variable "registrar_version" { type = string }
variable "domain_name" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9-]+\\.oxide\\.dev\\.zk\\.money$", var.domain_name))
    error_message = "domain_name must be one label under oxide.dev.zk.money to match the shared certificate."
  }
}
variable "public_zone_id" { type = string }
variable "alarm_topic_arn" { type = string }
variable "release_artifact_kms_key_arns" {
  type    = set(string)
  default = []
}
variable "router_ip_budget_mb" {
  type    = number
  default = 2048
  validation {
    condition     = var.router_ip_budget_mb > 0 && var.router_ip_budget_mb == floor(var.router_ip_budget_mb)
    error_message = "router_ip_budget_mb must be a positive integer."
  }
}
variable "lease_ms" {
  type    = number
  default = 90000
  validation {
    condition     = var.lease_ms >= 5000 && var.lease_ms <= 300000
    error_message = "lease_ms must be between 5000 and 300000."
  }
}
variable "drain_ms" {
  type    = number
  default = 120000
  validation {
    condition     = var.drain_ms >= 1000 && var.drain_ms <= 240000
    error_message = "drain_ms must be between 1000 and 240000."
  }
}
variable "router_view_ms" {
  type    = number
  default = 25000
  validation {
    condition     = var.router_view_ms > 10000 && var.router_view_ms <= 60000
    error_message = "router_view_ms must exceed the 10000 ms discovery interval and be at most 60000."
  }
}
variable "registrar_desired_count" {
  type    = number
  default = 0
  validation {
    condition     = contains([0, 1], var.registrar_desired_count)
    error_message = "The first release supports zero or one registrar task."
  }
}

variable "releases" {
  type = list(object({
    id                      = string
    asg_name                = string
    manifest                = object({ bucket = string, key = string, version_id = string, sha256 = string })
    portal_deployment_block = string
    portal_code_hash        = string
    l2_artifact             = object({ bucket = string, key = string, version_id = string, sha256 = string })
  }))
  validation {
    condition = (
      length(var.releases) > 0 &&
      length(distinct([for release in var.releases : release.id])) == length(var.releases) &&
      length(distinct([for release in var.releases : release.asg_name])) == length(var.releases) && alltrue([
        for release in var.releases :
        can(regex("^[a-z0-9][a-z0-9-]{2,30}$", release.id)) &&
        can(regex("^[0-9]+$", release.portal_deployment_block)) &&
        can(regex("^0x[0-9a-fA-F]{64}$", release.portal_code_hash)) &&
        can(regex("^[a-f0-9]{64}$", release.manifest.sha256)) &&
        can(regex("^[a-f0-9]{64}$", release.l2_artifact.sha256)) &&
        length(release.manifest.version_id) > 0 && length(release.l2_artifact.version_id) > 0
      ])
    )
    error_message = "Each fleet release needs reviewed IDs, hashes, object versions, and Portal inputs."
  }
}
