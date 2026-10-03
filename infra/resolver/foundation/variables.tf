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
    condition     = can(regex("^[a-z]{1,4}-v[1-9][0-9]*$", var.namestack_id)) && length(var.namestack_id) <= 32
    error_message = "namestack_id must be 1-4 lowercase letters followed by -vN, at most 32 characters."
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
  type    = string
  default = "17.11"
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
  type    = string
  default = "8.2"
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
