variable "name" {
  description = "Short identifier for this host. Resource names are `oxide-<name>-host`; pick something stable per environment (e.g. `tee-dev`)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "key_name" {
  description = "EC2 key pair name in this region. Create one ahead of time with `aws ec2 create-key-pair --key-name oxide-tee-dev --query KeyMaterial --output text > ~/.ssh/oxide-tee-dev.pem && chmod 600 ~/.ssh/oxide-tee-dev.pem`."
  type        = string
}

variable "instance_type" {
  description = "Nitro-Enclaves-capable instance type. T-family / bare-metal / X1 are not supported by Nitro Enclaves."
  type        = string
  default     = "c5.xlarge"
  validation {
    condition = contains(
      ["c5.xlarge", "c5.2xlarge", "m5.xlarge", "m5.2xlarge", "r5.xlarge"],
      var.instance_type,
    )
    error_message = "instance_type must be one of c5.xlarge, c5.2xlarge, m5.xlarge, m5.2xlarge, r5.xlarge."
  }
}

variable "vpc_id" {
  description = "VPC ID. Default empty = use the region's default VPC (matches the legacy stack.yaml behavior)."
  type        = string
  default     = ""
}

variable "subnet_id" {
  description = "Subnet ID. Default empty = pick the first default-for-az subnet in vpc_id."
  type        = string
  default     = ""
}

variable "ami_id" {
  description = "AMI ID. Default empty = latest AL2023 from the SSM public parameter (refreshes ~monthly)."
  type        = string
  default     = ""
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

variable "allowed_http_cidr" {
  description = "CIDR allowed to reach the proxy port. Default open — the wire payload is HPKE-sealed so the operator and any in-path attacker only see ciphertext."
  type        = string
  default     = "0.0.0.0/0"
  validation {
    condition     = can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/[0-9]{1,2}$", var.allowed_http_cidr))
    error_message = "allowed_http_cidr must be a CIDR like 0.0.0.0/0 or 10.0.0.0/16."
  }
}

variable "proxy_port" {
  description = "TCP port the proxy listens on (host-side). Matches enclave/systemd/oxide-tee-proxy.service."
  type        = number
  default     = 8080
  validation {
    condition     = var.proxy_port > 1024 && var.proxy_port <= 65535
    error_message = "proxy_port must be in the unprivileged range (1025-65535)."
  }
}

variable "enclave_cpu_count" {
  description = "vCPUs reserved for the enclave allocator. Nitro requires >= 2 enclave vCPUs and leaves the rest to the host."
  type        = number
  default     = 2
  validation {
    condition     = var.enclave_cpu_count >= 2 && var.enclave_cpu_count <= 32
    error_message = "enclave_cpu_count must be between 2 and 32."
  }
}

variable "enclave_memory_mib" {
  description = "MiB reserved for the enclave allocator. Must be >= ~4x the EIF size to allow boot-time tmpfs unpack."
  type        = number
  default     = 4096
  validation {
    condition     = var.enclave_memory_mib >= 1024
    error_message = "enclave_memory_mib must be >= 1024 (Nitro minimum)."
  }
}

variable "root_volume_size_gb" {
  description = "Root EBS volume size in GiB. 50 is comfortable for Docker images + EIF + logs."
  type        = number
  default     = 50
  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb <= 500
    error_message = "root_volume_size_gb must be between 30 and 500."
  }
}

variable "root_volume_kms_key_id" {
  description = "KMS key for root-volume encryption. Default empty = AWS-managed alias/aws/ebs (account-default EBS encryption from oxide-account applies regardless). Set to a CMK ARN for envs that require per-tenant key isolation."
  type        = string
  default     = ""
}

variable "allocate_eip" {
  description = "Allocate a fresh Elastic IP and attach it to the instance. Default true — keeps the IP stable across stop/start, which matters for clients pinned to the proxy URL."
  type        = bool
  default     = true
}

variable "node_major_version" {
  description = "Major Node.js version installed via NodeSource. Matches the proxy's runtime; bump when yarn-project bumps."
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
