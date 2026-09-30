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
variable "platform_state_bucket" {
  type    = string
  default = "oxidepoc-tee-tfstate-dev-537528034684"
}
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
variable "public_zone_id" {
  type    = string
  default = "Z01715522FIDASW0IGSKG"
}
variable "alarm_topic_arn" {
  type    = string
  default = "arn:aws:sns:eu-west-2:537528034684:oxidepoc-dev-alerts"
}
variable "release_artifact_kms_key_arns" {
  type    = set(string)
  default = ["arn:aws:kms:eu-west-2:537528034684:key/54d34137-ce43-4a18-9815-7a26f814d578"]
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

variable "catalog_bucket" { type = string }

variable "releases" {
  type = list(object({
    id           = string
    asg_name     = string
    host_release = object({ path = string, sha256 = string })
    core         = object({ path = string, sha256 = string })
  }))
  validation {
    condition = (
      length(var.releases) >= 1 && length(var.releases) <= 2 &&
      length(distinct([for release in var.releases : release.id])) == length(var.releases) &&
      length(distinct([for release in var.releases : release.asg_name])) == length(var.releases) &&
      alltrue([for release in var.releases :
        can(regex("^enc-[a-z0-9-]{1,27}$", release.id)) &&
        release.host_release.path == "oxide-poc/dev/deployments/host/${release.id}/${release.host_release.sha256}.json" &&
        can(regex("^oxide-poc/dev/deployments/bridge/brg-[a-z0-9-]+/[a-f0-9]{64}\\.json$", release.core.path)) &&
        endswith(release.core.path, "/${release.core.sha256}.json")
      ])
    )
    error_message = "Select one host release, or two distinct releases during a host update."
  }
}
