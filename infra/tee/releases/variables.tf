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
    condition     = can(regex("^flt-[a-z0-9-]{1,12}$", var.fleet_id))
    error_message = "fleet_id must start with flt- and contain at most 16 lowercase letters, digits, or hyphens."
  }
}

variable "platform_state_bucket" {
  type    = string
  default = "oxidepoc-tee-tfstate-dev-537528034684"
}

variable "enclave_ids" {
  type    = set(string)
  default = []
  validation {
    condition     = alltrue([for id in var.enclave_ids : can(regex("^enc-[a-z0-9-]{1,27}$", id))])
    error_message = "enclave_ids must contain valid enclave IDs."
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
      can(regex("^enc-[a-z0-9-]{1,27}$", id)) &&
      can(regex("^[a-z0-9][a-z0-9.-]+$", ref.bucket)) &&
      ref.key == "deployments/dev/enclave/${id}/locks/${ref.sha256}.json" &&
      length(ref.versionId) > 0 && ref.versionId != "null" &&
      can(regex("^[a-f0-9]{64}$", ref.sha256))
    ])
    error_message = "lock_refs must contain enclave IDs and pinned S3 lock versions with SHA256 values."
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
  type    = string
  default = "arn:aws:kms:eu-west-2:537528034684:key/54d34137-ce43-4a18-9815-7a26f814d578"
}
