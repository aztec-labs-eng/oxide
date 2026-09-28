variable "aws_region" {
  type    = string
  default = "eu-west-2"
  validation {
    condition     = var.aws_region == "eu-west-2"
    error_message = "The first TEE fleet is scoped to eu-west-2."
  }
}

variable "fleet_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.fleet_id))
    error_message = "fleet_id must be 2-16 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit."
  }
}

variable "platform_state_bucket" {
  type = string
}

variable "release_ids" {
  type    = set(string)
  default = []
  validation {
    condition     = alltrue([for id in var.release_ids : can(regex("^[a-z0-9][a-z0-9-]{2,30}$", id))])
    error_message = "release_ids must contain valid lowercase release IDs."
  }
}

variable "lock_refs" {
  type = map(object({
    bucket    = string
    key       = string
    versionId = string
    sha256    = string
  }))
  default = {}
  validation {
    condition = alltrue([
      for id, ref in var.lock_refs :
      can(regex("^[a-z0-9][a-z0-9-]{2,30}$", id)) &&
      can(regex("^[a-z0-9][a-z0-9.-]+$", ref.bucket)) &&
      ref.key == "tee/releases/locks/${id}/${ref.sha256}/lock.json" &&
      length(ref.versionId) > 0 && ref.versionId != "null" &&
      can(regex("^[a-f0-9]{64}$", ref.sha256))
    ])
    error_message = "lock_refs must contain release IDs and pinned S3 lock versions with SHA256 values."
  }
}
variable "instance_type" {
  type = string
}

variable "enclave_cpu_count" {
  type = number
}

variable "enclave_memory_mib" {
  type = number
}

variable "artifact_kms_key_arn" {
  type    = string
  default = null
}
