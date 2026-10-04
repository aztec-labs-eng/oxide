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
    condition     = can(regex("^[a-z]{1,4}-v[1-9][0-9]*$", var.fleet_id)) && length(var.fleet_id) <= 32
    error_message = "fleet_id must be 1-4 lowercase letters followed by -vN, at most 32 characters."
  }
}
variable "platform_state_bucket" { type = string }
variable "catalog_bucket" { type = string }
variable "catalog_prefix" {
  type = string
  validation {
    condition     = can(regex("^[A-Za-z0-9/._-]+/$", var.catalog_prefix)) && !strcontains(var.catalog_prefix, "..")
    error_message = "catalog_prefix must be a safe S3 key prefix ending in /."
  }
}
variable "host_id" { type = string }
variable "hosts" {
  type = map(object({
    ref    = object({ path = string, sha256 = string })
    ami_id = string
  }))
  validation {
    condition = contains(keys(var.hosts), var.host_id) && alltrue([for id, host in var.hosts :
      can(regex("^enc-[a-z0-9-]{1,27}$", id)) &&
      host.ref.path == "${var.catalog_prefix}deployments/host/${id}/${host.ref.sha256}.json" &&
      can(regex("^[a-f0-9]{64}$", host.ref.sha256)) &&
      can(regex("^ami-[a-f0-9]{8,17}$", host.ami_id))
    ])
    error_message = "Invalid selected or retained host release."
  }
}
variable "instance_type" {
  type    = string
  default = "m6i.xlarge"
}
variable "enclave_cpu_count" {
  type    = number
  default = 2
}
variable "enclave_memory_mib" {
  type    = number
  default = 12288
}
variable "artifact_kms_key_arn" {
  type = string
  validation {
    condition     = startswith(var.artifact_kms_key_arn, "arn:aws:kms:")
    error_message = "artifact_kms_key_arn must be a KMS key ARN."
  }
}
