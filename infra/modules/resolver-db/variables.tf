variable "name" {
  description = "Short identifier for this store. Resource names are `oxide-<name>` (e.g. `resolver-db-dev`)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "region" {
  description = "Region the store lives in. Used to scope the proxy role's kms:ViaService condition."
  type        = string
}

variable "vpc_id" {
  description = "VPC holding the store, its proxy, and the gateway fleet."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnets for the DB subnet group and the proxy's ENIs. At least two AZs (RDS requirement)."
  type        = list(string)
  validation {
    condition     = length(var.private_subnet_ids) >= 2
    error_message = "private_subnet_ids must span at least two AZs."
  }
}

variable "gateway_security_group_id" {
  description = "Security group of the resolver gateway fleet. Admitted to the proxy on 5432."
  type        = string
}

variable "peer_cidr_block" {
  description = "CIDR of the peered VPC carrying the singleton watcher host. Admitted to the proxy on 5432 by CIDR — peering gives no cross-VPC SG references."
  type        = string
}

variable "kms_key_arn" {
  description = "App CMK. Encrypts storage, snapshots, and the master-credential secret."
  type        = string
}

variable "credential_secret_name" {
  description = "Secrets Manager name for the master credential ({username, password} JSON), e.g. `oxide/<deployment-env>/resolver-db-master`."
  type        = string
}

variable "ephemeral" {
  description = "Allow immediate credential and database deletion without a final snapshot."
  type        = bool
  default     = false
}

variable "master_username" {
  description = "Master role name. Shared by the gateway fleet and the watcher — see README on why there is no per-app role."
  type        = string
  default     = "oxide"
  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.master_username))
    error_message = "master_username must be lowercase, start with a letter, and use only letters/digits/underscore."
  }
}

variable "database_name" {
  description = "Initial database name."
  type        = string
  default     = "resolver"
}

variable "engine_version" {
  description = "Postgres major version. Minor upgrades apply automatically in the maintenance window."
  type        = string
  default     = "16"
}

variable "instance_class" {
  description = "Instance class. The workload is four statement shapes over a few hundred MB, so the smallest graviton burstable is sized right."
  type        = string
  default     = "db.t4g.micro"
}

variable "allocated_storage_gb" {
  description = "Allocated gp3 storage in GiB. The one-day retention window bounds real usage far below this."
  type        = number
  default     = 20
  validation {
    condition     = var.allocated_storage_gb >= 20 && var.allocated_storage_gb <= 200
    error_message = "allocated_storage_gb must be between 20 and 200."
  }
}

variable "backup_retention_days" {
  description = "Automated backup retention. Records expire after a day, so this exists for operator error, not for long-range recovery."
  type        = number
  default     = 7
  validation {
    condition     = var.backup_retention_days >= 1 && var.backup_retention_days <= 35
    error_message = "backup_retention_days must be between 1 and 35."
  }
}

variable "ca_cert_identifier" {
  description = "RDS CA bundle the instance presents. Must match the bundle the clients verify against."
  type        = string
  default     = "rds-ca-rsa2048-g1"
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
