variable "name" {
  description = "Short identifier for this cache. Resource names are `oxide-<name>` (e.g. `resolver-cache-dev`)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "vpc_id" {
  description = "VPC holding the cache and the gateway fleet."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnets for the cache subnet group."
  type        = list(string)
  validation {
    condition     = length(var.private_subnet_ids) >= 1
    error_message = "private_subnet_ids must not be empty."
  }
}

variable "engine" {
  description = "Cache engine. Valkey is the cheaper drop-in; `redis` works on providers older than 5.72."
  type        = string
  default     = "valkey"
  validation {
    condition     = contains(["valkey", "redis"], var.engine)
    error_message = "engine must be valkey or redis."
  }
}

variable "engine_version" {
  description = "Engine version."
  type        = string
  default     = "7.2"
}

variable "parameter_group_name" {
  description = "Parameter group. Must match the engine family."
  type        = string
  default     = "default.valkey7"
}

variable "node_type" {
  description = "Node type. The workload is one hash field per (IP, name) pair, so the smallest graviton node is sized right."
  type        = string
  default     = "cache.t4g.micro"
}

variable "port" {
  description = "Cache port."
  type        = number
  default     = 6379
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}

variable "peer_cidr_block" {
  description = "CIDR of the peered VPC carrying the resolver host. Admitted on the cache port; SG references do not cross a peering."
  type        = string
}
