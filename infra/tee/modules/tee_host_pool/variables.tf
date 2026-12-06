variable "name" {
  type = string
}

variable "fleet_id" {
  type = string
}

variable "environment" {
  type = string
}

variable "subnet_ids" {
  type = list(string)
  validation {
    condition     = length(var.subnet_ids) >= 2
    error_message = "Pass at least two private host subnet IDs."
  }
}

variable "security_group_id" {
  type = string
}

variable "release" {
  type = object({
    id             = string
    bucket         = string
    catalog_prefix = string
    host_ref       = object({ path = string, sha256 = string })
    host           = any
    ami_id         = string
  })
  validation {
    condition = (
      can(regex("^enc-[a-z0-9-]{1,27}$", var.release.id)) &&
      can(regex("^[a-z0-9][a-z0-9.-]+$", var.release.bucket)) &&
      can(regex("^ami-[a-f0-9]{8,17}$", var.release.ami_id)) &&
      var.release.host_ref.path == "${var.release.catalog_prefix}deployments/host/${var.release.id}/${var.release.host_ref.sha256}.json"
    )
    error_message = "Invalid host release selection."
  }
}

variable "instance_type" {
  type = string
}

variable "host_proxy_port" {
  type = number
  validation {
    condition     = var.host_proxy_port >= 1024 && var.host_proxy_port <= 65535 && floor(var.host_proxy_port) == var.host_proxy_port
    error_message = "host_proxy_port must be an unprivileged TCP port."
  }
}

variable "enclave_cpu_count" {
  type = number
  validation {
    condition     = var.enclave_cpu_count >= 2 && floor(var.enclave_cpu_count) == var.enclave_cpu_count
    error_message = "Reserve at least two whole vCPUs for Nitro."
  }
}

variable "enclave_memory_mib" {
  type = number
  validation {
    condition     = var.enclave_memory_mib >= 512 && floor(var.enclave_memory_mib) == var.enclave_memory_mib
    error_message = "Reserve at least 512 MiB of whole-number memory."
  }
}

variable "desired_capacity" {
  type    = number
  default = 1
  validation {
    condition     = var.desired_capacity >= 0 && floor(var.desired_capacity) == var.desired_capacity
    error_message = "desired_capacity must be a nonnegative integer."
  }
}

variable "max_size" {
  type    = number
  default = 2
}

variable "root_volume_gib" {
  type    = number
  default = 100
}

variable "artifact_kms_key_arn" {
  type    = string
  default = null
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "log_forwarder_arn" {
  description = "Log forwarder function, or null."
  type        = string
  default     = null
}

variable "alarm_topic_arn" {
  type = string
}
