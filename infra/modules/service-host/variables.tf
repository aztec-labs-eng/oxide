variable "name" {
  description = "Short identifier for this host substrate. Resource names are `oxide-<name>-host` (e.g. `svc-dev`)."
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
  description = "Instance type for the service host."
  type        = string
  default     = "t3.2xlarge"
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
  description = "Give the host a public IP so SSM + ECR are reachable without a NAT gateway and the EIP can attach. Set false for a fully-private posture (private subnets + NAT). The service ports are gated by the SG regardless (account public, resolver from CloudFront ranges)."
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

variable "account_service_port" {
  description = "TCP port account-service listens on. Reached directly on the host's public EIP (no ALB)."
  type        = number
  default     = 8082
  validation {
    condition     = var.account_service_port > 1024 && var.account_service_port <= 65535
    error_message = "account_service_port must be in the unprivileged range (1025-65535)."
  }
}

variable "resolver_service_port" {
  description = "TCP port resolver-service listens on. Reachable only from CloudFront origin ranges (no ALB)."
  type        = number
  default     = 8081
  validation {
    condition     = var.resolver_service_port > 1024 && var.resolver_service_port <= 65535
    error_message = "resolver_service_port must be in the unprivileged range (1025-65535)."
  }
}

variable "account_public_cidr" {
  description = "CIDR allowed to reach account-service directly (no ALB). Default open — testnet-only posture: account-service signs sponsorships/name-claims that cost nothing on Sepolia, so public exposure is acceptable. Restrict for any env with real value."
  type        = string
  default     = "0.0.0.0/0"
  validation {
    condition     = can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/[0-9]{1,2}$", var.account_public_cidr))
    error_message = "account_public_cidr must be a CIDR like 0.0.0.0/0 or 10.0.0.0/16."
  }
}

variable "root_volume_size_gb" {
  description = "Root EBS volume size in GiB. 50 is comfortable for Docker images + the LMDB store + logs."
  type        = number
  default     = 50
  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb <= 500
    error_message = "root_volume_size_gb must be between 30 and 500."
  }
}

variable "root_volume_kms_key_id" {
  description = "KMS key for root-volume encryption. Default empty = AWS-managed alias/aws/ebs. Set a CMK ARN for per-tenant key isolation."
  type        = string
  default     = ""
}

variable "node_major_version" {
  description = "Major Node.js version installed via NodeSource. Matches the service runtime; bump when yarn-project bumps."
  type        = number
  default     = 24
  validation {
    condition     = var.node_major_version >= 20
    error_message = "node_major_version must be >= 20 (NodeSource only ships LTS streams)."
  }
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}

variable "account_id" {
  description = "Account the host runs in. Scopes the log-group grant of the host role."
  type        = string
}

variable "region" {
  description = "Region the host runs in. Scopes the log-group grant of the host role."
  type        = string
}

variable "deployment_env_name" {
  description = "Deployment env this substrate belongs to. Scopes the resolver log groups the host role may write to."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be a short lowercase slug."
  }
}
