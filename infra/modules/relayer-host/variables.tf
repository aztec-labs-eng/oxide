variable "name" {
  description = "Short identifier for this host substrate. Resource names are `oxide-<name>-host` (e.g. `relayer-dev`)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "key_name" {
  description = "EC2 key pair name in this region. Created out-of-band."
  type        = string
}

variable "instance_type" {
  description = "Instance type for a relayer host. The relayer is a small background worker; a burstable instance is plenty."
  type        = string
  default     = "t3.small"
}

variable "vpc_id" {
  description = "VPC ID for the security group. Default empty = use the region's default VPC. Must match the VPC the host is launched into."
  type        = string
  default     = ""
}

variable "ami_id" {
  description = "AMI baked into the launch template. Default empty = latest AL2023 from the SSM public parameter at apply time."
  type        = string
  default     = ""
}

variable "associate_public_ip" {
  description = "Give the host a public IP so SSM + ECR are reachable without a NAT gateway. Set false for a fully-private posture (private subnets + NAT). The relayer has no inbound listener either way."
  type        = bool
  default     = true
}

variable "allowed_ssh_cidr" {
  description = "CIDR allowed to SSH (port 22). Default open since SSH is key-only on AL2023; override to `<your-ip>/32` for prod-like envs."
  type        = string
  default     = "0.0.0.0/0"
  validation {
    condition     = can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/[0-9]{1,2}$", var.allowed_ssh_cidr))
    error_message = "allowed_ssh_cidr must be a CIDR like 0.0.0.0/0 or 10.0.0.0/16."
  }
}

variable "root_volume_size_gb" {
  description = "Root EBS volume size in GiB. 30 is comfortable for the relayer image + SQLite state + logs."
  type        = number
  default     = 30
  validation {
    condition     = var.root_volume_size_gb >= 20 && var.root_volume_size_gb <= 500
    error_message = "root_volume_size_gb must be between 20 and 500."
  }
}

variable "root_volume_kms_key_id" {
  description = "KMS key for root-volume encryption. Default empty = AWS-managed alias/aws/ebs. Set a CMK ARN for per-tenant key isolation."
  type        = string
  default     = ""
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}

variable "deployment_env_name" {
  description = "Deployment env this substrate belongs to. Names the relayer dashboard and scopes its queries."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be a short lowercase slug."
  }
}

variable "region" {
  description = "AWS region, used by the dashboard widgets."
  type        = string
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic the SDN and blocked-L1-operation alarms notify. Empty disables notification (the alarms still evaluate)."
  type        = string
  default     = ""
}

variable "alarms_enabled" {
  description = "Create the relayer alarms. Set false for an env that runs no Labs relayer."
  type        = bool
  default     = true
}

variable "telemetry_missing_minutes" {
  description = "Consecutive one-minute periods without relayer telemetry that make the missing-telemetry alarm active."
  type        = number
}
