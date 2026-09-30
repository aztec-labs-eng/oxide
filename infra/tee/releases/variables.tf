variable "aws_region" {
  type    = string
  default = "eu-west-2"
}
variable "fleet_id" {
  type = string
  validation {
    condition     = can(regex("^flt-[a-z0-9-]{1,12}$", var.fleet_id))
    error_message = "Invalid fleet ID."
  }
}
variable "platform_state_bucket" {
  type    = string
  default = "oxidepoc-tee-tfstate-dev-537528034684"
}
variable "catalog_bucket" { type = string }
variable "host_id" { type = string }
variable "hosts" {
  type = map(object({
    ref    = object({ path = string, sha256 = string })
    ami_id = string
  }))
  validation {
    condition = contains(keys(var.hosts), var.host_id) && alltrue([for id, host in var.hosts :
      can(regex("^enc-[a-z0-9-]{1,27}$", id)) &&
      host.ref.path == "oxide-poc/dev/deployments/host/${id}/${host.ref.sha256}.json" &&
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
  type    = string
  default = "arn:aws:kms:eu-west-2:537528034684:key/54d34137-ce43-4a18-9815-7a26f814d578"
}
