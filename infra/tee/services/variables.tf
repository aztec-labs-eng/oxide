variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "expected_account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_account_id))
    error_message = "expected_account_id must be a 12-digit AWS account ID."
  }
}
variable "fleet_id" {
  type = string
  validation {
    # The fleet_id grammar of deployer/src/lib/unit_id.ts.
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$", var.fleet_id)) && length(var.fleet_id) <= 32
    error_message = "fleet_id must be a lowercase DNS label, at most 32 characters."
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
variable "router_version" {
  type = string
  validation {
    condition     = can(regex("^sha256:[a-f0-9]{64}$", var.router_version))
    error_message = "router_version must identify the immutable router image digest."
  }
}
variable "registrar_version" {
  type = string
  validation {
    condition     = can(regex("^sha256:[a-f0-9]{64}$", var.registrar_version))
    error_message = "registrar_version must identify the immutable registrar image digest."
  }
}
variable "public_zone_id" { type = string }
# Fleet routers answer at <fleet_id>.<domain>; the ingress certificate is the wildcard for it.
variable "domain" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]+$", var.domain))
    error_message = "domain must be a DNS name."
  }
}
variable "alarm_topic_arn" {
  type = string
  validation {
    condition     = startswith(var.alarm_topic_arn, "arn:aws:sns:")
    error_message = "alarm_topic_arn must be an SNS topic ARN."
  }
}
variable "release_artifact_kms_key_arns" {
  type = set(string)
  validation {
    condition     = alltrue([for arn in var.release_artifact_kms_key_arns : startswith(arn, "arn:aws:kms:")])
    error_message = "release_artifact_kms_key_arns must be KMS key ARNs."
  }
}

variable "router_ip_budget_mb" {
  type    = number
  default = 2048
  validation {
    condition     = var.router_ip_budget_mb > 0 && var.router_ip_budget_mb == floor(var.router_ip_budget_mb)
    error_message = "router_ip_budget_mb must be a positive integer."
  }
}
# Requests per 5 minutes that end with no routable or reachable TEE.
variable "router_unroutable_request_threshold" {
  type    = number
  default = 10
  validation {
    condition     = var.router_unroutable_request_threshold >= 0 && var.router_unroutable_request_threshold == floor(var.router_unroutable_request_threshold)
    error_message = "router_unroutable_request_threshold must be a non-negative integer."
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
  description = "Registrar tasks: 0 before the fleet has hosts, 1 when the fleet is in service. The fleet alarms exist only at 1."
  type        = number
  default     = 0
  validation {
    condition     = contains([0, 1], var.registrar_desired_count)
    error_message = "The first release supports zero or one registrar task."
  }
}

variable "catalog_bucket" { type = string }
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

variable "releases" {
  type = list(object({
    id           = string
    host_release = object({ path = string, sha256 = string })
  }))
  validation {
    condition = (
      length(var.releases) >= 1 && length(var.releases) <= 2 &&
      length(distinct([for release in var.releases : release.id])) == length(var.releases) &&
      alltrue([for release in var.releases :
        can(regex("^enc-[a-z0-9-]{1,27}$", release.id)) &&
        release.host_release.path == "${var.catalog_prefix}deployments/host/${release.id}/${release.host_release.sha256}.json"
      ])
    )
    error_message = "Select one host release, or two distinct releases during a host update."
  }
}

# The bridge factory whose TeeRegistry the registrar registers enclaves on.
variable "bridge_factory" {
  type = object({ path = string, sha256 = string })
  validation {
    condition = try(
      startswith(var.bridge_factory.path, "${var.catalog_prefix}deployments/bridge-factory/") &&
      can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?/[a-f0-9]{64}\\.json$", trimprefix(var.bridge_factory.path, "${var.catalog_prefix}deployments/bridge-factory/"))) &&
      length(split("/", trimprefix(var.bridge_factory.path, "${var.catalog_prefix}deployments/bridge-factory/"))[0]) <= 32 &&
    endswith(var.bridge_factory.path, "/${var.bridge_factory.sha256}.json"), false)
    error_message = "bridge_factory must be a bridge factory revision in this catalog."
  }
}

variable "tee_registry" {
  type = object({
    address          = string
    deployment_block = string
    code_hash        = string
    l1_chain_id      = number
    rollup_version   = string
  })
  validation {
    condition = (
      can(regex("^0x[0-9a-f]{40}$", var.tee_registry.address)) &&
      can(regex("^[1-9][0-9]*$", var.tee_registry.deployment_block)) &&
      can(regex("^0x[0-9a-f]{64}$", var.tee_registry.code_hash)) &&
      var.tee_registry.l1_chain_id > 0 &&
      can(regex("^(0|[1-9][0-9]*)$", var.tee_registry.rollup_version))
    )
    error_message = "tee_registry must name a lowercase address, its deployment block, its code hash, its L1 chain and its L2."
  }
}
