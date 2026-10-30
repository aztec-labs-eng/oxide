variable "environment" {
  type        = string
  description = "Environment to stand up; its account, region, zone and domain come from environments/profiles/<environment>.json."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]*$", var.environment))
    error_message = "environment must be a lowercase deployment environment name."
  }
  validation {
    condition     = fileexists("${path.module}/../../environments/profiles/${var.environment}.json")
    error_message = "environments/profiles has no facts for this environment."
  }
}

variable "tee_host_parent_ami_ids" {
  type        = map(string)
  description = "Reviewed Amazon Linux 2023 x86_64 parent AMI for each region, all from one release: al2023-ami-2023.12.20261026.1-kernel-6.18-x86_64."
  default = {
    eu-west-2 = "ami-0c0d6c1f6e60e2599"
    us-east-1 = "ami-04b938437b69a2c9c"
  }
}

variable "tee_host_node_version" {
  type        = string
  description = "Pinned Node 24 version for the TEE parent host."
  default     = "24.22.1"

  validation {
    condition     = can(regex("^24\\.[0-9]+\\.[0-9]+$", var.tee_host_node_version))
    error_message = "The TEE host requires a pinned Node 24 patch version."
  }
}

variable "tee_host_node_sha256" {
  type        = string
  description = "Official SHA256 for node-v<version>-linux-x64.tar.gz."
  default     = "eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c"

  validation {
    condition     = can(regex("^[a-f0-9]{64}$", var.tee_host_node_sha256))
    error_message = "The Node archive SHA256 must be 64 lowercase hexadecimal characters."
  }
}

variable "tee_host_bake_revision" {
  type        = number
  description = "Bump for every parent, package, Node, or component change; creates a new image recipe and AMI."
  default     = 4

  validation {
    condition     = var.tee_host_bake_revision >= 1 && var.tee_host_bake_revision == floor(var.tee_host_bake_revision)
    error_message = "The TEE host bake revision must be a positive integer."
  }
}

variable "alerts_oncall_sns_url" {
  type        = string
  description = "Grafana OnCall Amazon SNS integration URL that receives the alerts topic; empty means no subscriber. root_terraform.sh loads it from ALERTS_ONCALL_SNS_URL."
  default     = ""
  sensitive   = true

  validation {
    condition     = var.alerts_oncall_sns_url == "" || startswith(var.alerts_oncall_sns_url, "https://")
    error_message = "alerts_oncall_sns_url must be empty or an https:// URL."
  }
}
