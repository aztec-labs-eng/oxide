variable "aws_region" { type = string }
variable "environment" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,14}[a-z0-9]$", var.environment))
    error_message = "environment must be a 2-16 character lowercase DNS label ending with a letter or digit."
  }
}
variable "expected_account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_account_id))
    error_message = "expected_account_id must be a 12-digit AWS account ID."
  }
}

variable "fleet_id" {
  type = string
  validation {
    # The fleet_id grammar of tools/deploy/src/lib/unit_id.ts.
    condition     = can(regex("^flt-[0-9]+$", var.fleet_id)) && length(var.fleet_id) <= 32
    error_message = "fleet_id must be flt-<digits>, at most 32 characters."
  }
}

variable "vpc_cidr" {
  type    = string
  default = "10.82.0.0/16"
}

variable "public_subnet_cidrs" {
  type    = list(string)
  default = ["10.82.0.0/24", "10.82.1.0/24"]
  validation {
    condition     = length(var.public_subnet_cidrs) == 2
    error_message = "Provide exactly two public subnet CIDRs."
  }
}

variable "service_subnet_cidrs" {
  type    = list(string)
  default = ["10.82.10.0/24", "10.82.11.0/24"]
  validation {
    condition     = length(var.service_subnet_cidrs) == 2
    error_message = "Provide exactly two service subnet CIDRs."
  }
}

variable "host_subnet_cidrs" {
  type    = list(string)
  default = ["10.82.20.0/24", "10.82.21.0/24"]
  validation {
    condition     = length(var.host_subnet_cidrs) == 2
    error_message = "Provide exactly two host subnet CIDRs."
  }
}

variable "host_proxy_port" {
  type    = number
  default = 3000
  validation {
    condition     = var.host_proxy_port >= 1024 && var.host_proxy_port <= 65535
    error_message = "host_proxy_port must be an unprivileged TCP port."
  }
}

variable "registrar_rpc_cidrs" {
  type    = set(string)
  default = ["0.0.0.0/0"]
  validation {
    condition     = alltrue([for cidr in var.registrar_rpc_cidrs : can(cidrnetmask(cidr))])
    error_message = "registrar_rpc_cidrs must contain valid IPv4 CIDRs."
  }
}
