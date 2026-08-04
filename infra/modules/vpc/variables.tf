variable "name" {
  description = "Short identifier for this VPC. Resource names are `oxide-<name>` (e.g. `resolver-dev`)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,28}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-30 chars (letters/digits/hyphen)."
  }
}

variable "cidr_block" {
  description = "VPC CIDR. Split into two /20 public and two /20 private subnets. Must not overlap the peered default VPC."
  type        = string
  default     = "10.20.0.0/16"
  validation {
    condition     = can(cidrsubnet(var.cidr_block, 4, 3))
    error_message = "cidr_block must be a CIDR with room for four /20 subnets (i.e. /16 through /20)."
  }
}

variable "tags" {
  description = "Tags to apply to every resource. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
