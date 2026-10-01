variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "namestack_id" {
  type = string
  validation {
    # The namestack_id grammar of tools/deploy/src/lib/unit_id.ts.
    condition     = can(regex("^ns-[0-9]+$", var.namestack_id)) && length(var.namestack_id) <= 32
    error_message = "namestack_id must be ns-<digits>, at most 32 characters."
  }
}
variable "vpc_cidr" {
  type = string
  validation {
    condition     = can(cidrsubnet(var.vpc_cidr, 3, 7))
    error_message = "vpc_cidr must leave room for six subnets."
  }
}
variable "availability_zones" {
  type = list(string)
  validation {
    condition     = length(var.availability_zones) == 2 && length(distinct(var.availability_zones)) == 2
    error_message = "Provide two distinct availability zones."
  }
}
variable "db_name" {
  type    = string
  default = "resolver"
}
variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}
variable "db_engine_version" {
  type = string
}
variable "db_allocated_storage_gb" {
  type    = number
  default = 20
}
variable "valkey_node_type" {
  type    = string
  default = "cache.t4g.micro"
}
variable "valkey_engine_version" {
  type = string
}
variable "bootstrap_enabled" {
  type    = bool
  default = false
}
variable "bootstrap_instance_type" {
  type    = string
  default = "t3.micro"
}
variable "log_retention_days" {
  type    = number
  default = 30
}
