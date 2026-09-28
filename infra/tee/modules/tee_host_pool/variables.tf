variable "name" {
  type = string
}

variable "fleet_id" {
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
    id                  = string
    manifest_bucket     = string
    manifest_key        = string
    manifest_version_id = string
    manifest_sha256     = string
    eif_object_key      = string
    eif_sha256          = string
    pcr0                = string
    pcr1                = string
    pcr2                = string
    source_commit       = string
    ami_id              = string
    host_runtime_bundle = object({
      bucket     = string
      key        = string
      version_id = string
      sha256     = string
    })
    proxy_bundle = object({
      bucket     = string
      key        = string
      version_id = string
      sha256     = string
    })
    bridge_context = object({
      portal_address   = string
      l1_chain_id      = string
      l2_token_address = string
      rollup_version   = string
    })
  })
  validation {
    condition = alltrue([
      can(regex("^[a-z0-9][a-z0-9-]{2,30}$", var.release.id)),
      can(regex("^[a-z0-9][a-z0-9.-]+$", var.release.manifest_bucket)),
      length(trimspace(var.release.manifest_version_id)) > 0,
      var.release.manifest_version_id != "null",
      can(regex("^[a-f0-9]{64}$", var.release.manifest_sha256)),
      can(regex("^[a-f0-9]{64}$", var.release.eif_sha256)),
      can(regex("^[a-fA-F0-9]{96}$", var.release.pcr0)),
      can(regex("^[a-fA-F0-9]{96}$", var.release.pcr1)),
      can(regex("^[a-fA-F0-9]{96}$", var.release.pcr2)),
      can(regex("^[a-f0-9]{40}$", var.release.source_commit)),
      can(regex("^ami-[a-fA-F0-9]+$", var.release.ami_id)),
      can(regex("^[a-z0-9][a-z0-9.-]+$", var.release.host_runtime_bundle.bucket)),
      length(trimspace(var.release.host_runtime_bundle.key)) > 0,
      length(trimspace(var.release.host_runtime_bundle.version_id)) > 0,
      var.release.host_runtime_bundle.version_id != "null",
      can(regex("^[a-f0-9]{64}$", var.release.host_runtime_bundle.sha256)),
      can(regex("^[a-z0-9][a-z0-9.-]+$", var.release.proxy_bundle.bucket)),
      length(trimspace(var.release.proxy_bundle.key)) > 0,
      length(trimspace(var.release.proxy_bundle.version_id)) > 0,
      var.release.proxy_bundle.version_id != "null",
      can(regex("^[a-f0-9]{64}$", var.release.proxy_bundle.sha256)),
      can(regex("^0x[a-fA-F0-9]{40}$", var.release.bridge_context.portal_address)),
      can(regex("^[1-9][0-9]*$", var.release.bridge_context.l1_chain_id)),
      can(regex("^0x[a-fA-F0-9]{64}$", var.release.bridge_context.l2_token_address)),
      can(regex("^(0|[1-9][0-9]*)$", var.release.bridge_context.rollup_version)),
      var.release.manifest_key == "artifacts/enclave/${var.release.source_commit}/${var.release.eif_sha256}/release.json",
      var.release.eif_object_key == "artifacts/enclave/${var.release.source_commit}/${var.release.eif_sha256}/oxide.eif",
      "${var.release.host_runtime_bundle.bucket}/${var.release.host_runtime_bundle.key}" != "${var.release.manifest_bucket}/${var.release.manifest_key}",
      "${var.release.host_runtime_bundle.bucket}/${var.release.host_runtime_bundle.key}" != "${var.release.manifest_bucket}/${var.release.eif_object_key}",
      "${var.release.proxy_bundle.bucket}/${var.release.proxy_bundle.key}" != "${var.release.manifest_bucket}/${var.release.manifest_key}",
      "${var.release.proxy_bundle.bucket}/${var.release.proxy_bundle.key}" != "${var.release.manifest_bucket}/${var.release.eif_object_key}",
      "${var.release.host_runtime_bundle.bucket}/${var.release.host_runtime_bundle.key}" != "${var.release.proxy_bundle.bucket}/${var.release.proxy_bundle.key}",
    ])
    error_message = "Release descriptor fields must match the published release path and pinned hashes."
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
