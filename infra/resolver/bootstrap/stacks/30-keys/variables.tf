
variable "env_name" {
  description = "Environment selecting keys/<name>.keys.yaml."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}$", var.env_name))
    error_message = "env_name must be 2-31 lowercase letters, digits, or hyphens."
  }
}

variable "operator_principal_arns" {
  description = "Ordered KMS operator roles; position zero is the provisioning principal."
  type        = list(string)
  nullable    = false
}

variable "organization_id" {
  description = "Organization id for the key policy's PrincipalOrgID condition. Null omits it."
  type        = string
  default     = null
}

variable "key_step_up_mechanism" {
  description = "How a human on the raw-ARN path proves step-up: `iam-mfa`, `principal-tag`, or `none`."
  type        = string
  default     = "principal-tag"
}

variable "key_step_up_principal_tag" {
  description = "The `{ key, value }` session tag the `principal-tag` mechanism asserts. Required only with that mechanism."
  type = object({
    key   = string
    value = string
  })
  default = null
}

variable "grant_retiring_principal_arn" {
  description = "Principal permitted to retire a signing grant, so revocation needs no apply."
  type        = string
  default     = null
}

variable "ephemeral" {
  description = "Whether this env is disposable. Shortens the key deletion window to AWS's 7-day minimum."
  type        = bool
  default     = false
}

variable "svc_host_instance_type" {
  type    = string
  default = "t3.2xlarge"
}
variable "geo_blocked_countries" {
  type    = list(string)
  default = []
}
variable "resolver_gateway_reserved_concurrency" {
  type    = number
  default = 60
}
variable "resolver_api_throttle_rate" {
  type    = number
  default = 2
}
variable "resolver_api_throttle_burst" {
  type    = number
  default = 50
}
