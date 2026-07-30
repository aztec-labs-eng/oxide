variable "name" {
  description = "Short identifier for this host substrate. Resource names are `oxide-<name>-host`; pick something stable per environment (e.g. `tee-dev`)."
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
  description = "Nitro-Enclaves-capable instance type baked into the launch template. T-family / bare-metal / X1 are not supported by Nitro Enclaves. The per-version deploy may override at RunInstances time."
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
  description = "VPC ID for the security group. Default empty = use the region's default VPC."
  type        = string
  default     = ""
}

variable "subnet_id" {
  description = "Subnet hint for callers. The launch template itself is subnet-agnostic (the per-version deploy picks a subnet at RunInstances); kept for symmetry and future use."
  type        = string
  default     = ""
}

variable "ami_id" {
  description = "AMI baked into the launch template. Default empty = latest AL2023 from the SSM public parameter at apply time. The per-version deploy can launch `$Latest` or override the AMI."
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
  description = "KMS key for root-volume encryption. Default empty = AWS-managed alias/aws/ebs (account-default EBS encryption applies regardless). Set to a CMK ARN for per-tenant key isolation."
  type        = string
  default     = ""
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

variable "nitro_cli_version" {
  description = <<-DESC
    RPM version-release of `aws-nitro-enclaves-cli` to install, e.g. `1.3.4-1.amzn2023`. Its bundled
    kernel/init blobs are packaged into every EIF, so this is a PCR0 input: a package release changes
    PCR0 for a byte-identical image. Empty tracks whatever the repo serves at launch, which is only
    safe for a version whose PCR0 is not yet approved on-chain — once the portal renounces ownership
    the approved set is final and a drifted PCR0 can never be registered. Pin it to the
    `nitroCliVersion` the deploy records, or read it off a live host with
    `rpm -q --queryformat '%%{VERSION}-%%{RELEASE}' aws-nitro-enclaves-cli`.
  DESC
  type        = string
  default     = ""
  validation {
    condition     = var.nitro_cli_version == "" || can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+-[0-9A-Za-z._]+$", var.nitro_cli_version))
    error_message = "nitro_cli_version must be empty or an RPM version-release like 1.3.4-1.amzn2023."
  }
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
