variable "aws_region" {
  type    = string
  default = "eu-west-2"

  validation {
    condition     = var.aws_region == "eu-west-2"
    error_message = "This dev root is designed for eu-west-2."
  }
}

variable "expected_account_id" {
  type    = string
  default = "537528034684"

  validation {
    condition     = var.expected_account_id == "537528034684"
    error_message = "This dev root must target the reviewed zkmoney-dev account."
  }
}

variable "parent_zone_id" {
  type    = string
  default = "Z01715522FIDASW0IGSKG"

  validation {
    condition     = var.parent_zone_id == "Z01715522FIDASW0IGSKG"
    error_message = "This dev root must use the reviewed dev.zk.money hosted zone."
  }
}

variable "manifest_hostname" {
  type    = string
  default = "oxide.dev.zk.money"

  validation {
    condition     = var.manifest_hostname == "oxide.dev.zk.money"
    error_message = "This dev root currently owns only oxide.dev.zk.money."
  }
}

variable "tee_host_build_subnet_id" {
  type        = string
  description = "Public default-VPC subnet for temporary Image Builder instances."
  default     = "subnet-0e14bf907f7490d0f"
}

variable "tee_host_parent_ami_id" {
  type        = string
  description = "Reviewed Amazon Linux 2023 x86_64 parent AMI in eu-west-2."
  default     = "ami-07524133e69bdba59"
}

variable "tee_host_node_version" {
  type        = string
  description = "Pinned Node 24 version for the TEE parent host."
  default     = "24.21.0"

  validation {
    condition     = can(regex("^24\\.[0-9]+\\.[0-9]+$", var.tee_host_node_version))
    error_message = "The TEE host requires a pinned Node 24 patch version."
  }
}

variable "tee_host_node_sha256" {
  type        = string
  description = "Official SHA256 for node-v<version>-linux-x64.tar.gz."
  default     = "6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff"

  validation {
    condition     = can(regex("^[a-f0-9]{64}$", var.tee_host_node_sha256))
    error_message = "The Node archive SHA256 must be 64 lowercase hexadecimal characters."
  }
}

variable "tee_host_bake_revision" {
  type        = number
  description = "Bump for every parent, package, Node, or component change; creates a new image recipe and AMI."
  default     = 2

  validation {
    condition     = var.tee_host_bake_revision >= 1 && var.tee_host_bake_revision == floor(var.tee_host_bake_revision)
    error_message = "The TEE host bake revision must be a positive integer."
  }
}
