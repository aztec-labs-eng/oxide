variable "deployment_env_name" {
  description = "Environment name (dev/staging/prod)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.deployment_env_name))
    error_message = "deployment_env_name must be a short lowercase slug."
  }
}

variable "account_id" {
  description = "AWS account id, used in constructed ARNs and the (globally unique) EIF bucket name."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "region" {
  description = "Region, used in constructed ARNs."
  type        = string
}

variable "kms_key_arn" {
  description = "App CMK ARN. Encrypts the EIF bucket and gates the registrar's SSM/Secrets reads."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key/", var.kms_key_arn))
    error_message = "kms_key_arn must be a fully-qualified KMS key ARN."
  }
}

variable "host_role_name" {
  description = "Name of the existing TEE host role (tee-host-role) the fleet inline policy attaches to."
  type        = string
}

variable "private_subnets" {
  description = "Private subnets to create, availability zone => CIDR. Fleet hosts and the registrar Lambda live here, egressing through one NAT gateway placed in the first AZ's public subnet. CIDRs must be free inside the VPC."
  type        = map(string)
  default = {
    "us-east-1a" = "172.31.240.0/24"
    "us-east-1b" = "172.31.241.0/24"
  }
  validation {
    condition     = length(var.private_subnets) > 0
    error_message = "at least one private subnet is required."
  }
}

variable "deploy_role_arn" {
  description = "Scoped deploy role ARN, allowed to read the registrar key slot."
  type        = string
}

variable "vpc_id" {
  description = "VPC for the fleet SGs and subnet discovery. Empty selects the default VPC."
  type        = string
  default     = ""
}

variable "router_port" {
  description = "HTTP port the router tasks listen on (ALB target port)."
  type        = number
  default     = 8080
}

variable "host_proxy_port" {
  description = "Port the per-host tee-proxy listens on. Must match PROXY_HTTP_PORT in the fleet host's boot config."
  type        = number
  default     = 8080
}

variable "container_insights" {
  description = "Enable Container Insights on the fleet ECS cluster: per-task router CPU/memory/network metrics. Costs ~10-15 custom metrics per live version service."
  type        = bool
  default     = false
}

variable "registrar_eth_low_threshold" {
  description = "Registrar ETH balance alarm threshold, in ETH."
  type        = number
  default     = 1
}

variable "geo_blocked_countries" {
  description = "ISO 3166-1 alpha-2 country codes blocked at the fleet ALB via an AWS WAF geo-match rule."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for c in var.geo_blocked_countries : can(regex("^[A-Z]{2}$", c))])
    error_message = "each geo_blocked_countries entry must be a two-letter uppercase ISO 3166-1 alpha-2 code."
  }
}

variable "public_eifs_enabled" {
  description = "Serve the measured EIFs and their measurements to the public through CloudFront, so anyone can run and verify the enclave."
  type        = bool
  default     = false
}

variable "public_eifs_dns" {
  description = "Custom domain for the public CDN distribution: the record name, its public Route 53 zone, and a us-east-1 ACM certificate that covers the name. Null serves from the *.cloudfront.net domain."
  type = object({
    domain_name         = string
    zone_id             = string
    acm_certificate_arn = string
  })
  default = null
}

variable "tags" {
  description = "Additional tags. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}
