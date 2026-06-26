variable "name" {
  description = "Short identifier. Used in the distribution comment + tags (e.g. `resolver-dev`)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,40}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-42 chars (letters/digits/hyphen)."
  }
}

variable "origin_domain" {
  description = "DNS name of the ALB origin CloudFront forwards to (e.g. the public resolver ALB's dns_name)."
  type        = string
}

variable "tags" {
  description = "Tags applied to the distribution. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
