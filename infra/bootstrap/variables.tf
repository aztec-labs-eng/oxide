# Defaults target the dev account (694559095512). Apply to another account/env
# by passing `-var-file=deployment-envs/<deployment-env>.tfvars` and matching the backend key.

variable "account_id" {
  description = "12-digit AWS account ID this bootstrap targets. One account per env."
  type        = string
  default     = "694559095512"
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "deployment_env_name" {
  description = "Logical env name (dev | staging | prod). Drives resource naming, SSM/secret prefixes, and OIDC subjects."
  type        = string
  default     = "dev"
  validation {
    condition     = contains(["dev", "staging", "prod"], var.deployment_env_name)
    error_message = "deployment_env_name must be one of dev, staging, prod."
  }
}

variable "region" {
  description = "Primary region. us-east-1 is required — CloudFront ACM certs must live there and the stack is pinned to it."
  type        = string
  default     = "us-east-1"
}

variable "l1_chain_id" {
  description = "L1 chain id this env's portals bind to (1 = Ethereum mainnet, 11155111 = Sepolia, 31337 = local anvil). Published to /oxide/<deployment-env>/l1/chain-id."
  type        = string
  default     = "11155111"
  validation {
    condition     = can(regex("^[0-9]+$", var.l1_chain_id))
    error_message = "l1_chain_id must be a decimal chain id string."
  }
}

variable "ec2_key_name" {
  description = "EC2 key pair name for the TEE host launch template. Created out-of-band (see README) and referenced by name; replacing it forces a new launch-template version."
  type        = string
  default     = "oxide-tee-dev"
}

variable "svc_host_instance_type" {
  description = "Per-account override for the service-host instance type. Null uses the module default."
  type        = string
  default     = null
  validation {
    condition     = var.svc_host_instance_type != null && trimspace(var.svc_host_instance_type) != ""
    error_message = "svc_host_instance_type must not be null or empty."
  }
}

variable "tee_fleet_container_insights" {
  description = "Enable Container Insights on the TEE fleet ECS cluster. On in prod for always-on router metrics; off in dev/staging, where it is toggled by hand around load tests."
  type        = bool
  default     = false
}

variable "vpc_cidr" {
  description = "CIDR for the resolver VPC (data stores + gateway ENIs). Must not overlap the default VPC it peers with."
  type        = string
  default     = "10.20.0.0/16"
}

variable "resolver_gateway_reserved_concurrency" {
  description = "Reserved concurrency on the resolver gateway function. The primary spend cap: at most this many resolves prove at once, whatever load arrives. The apply only publishes it to SSM — the gateway stage script sets it on the function, so re-run the stage after changing it (the throttle, by contrast, applies immediately)."
  type        = number
  default     = 60
  validation {
    condition     = var.resolver_gateway_reserved_concurrency >= 1 && var.resolver_gateway_reserved_concurrency <= 200
    error_message = "resolver_gateway_reserved_concurrency must be between 1 and 200."
  }
}

variable "resolver_api_throttle_rate" {
  description = "Steady-state requests/sec the gateway's API admits. Excess sheds as 429s at the edge for free. Must satisfy Little's law against the reserved concurrency; a check block asserts it."
  type        = number
  default     = 2
  validation {
    condition     = var.resolver_api_throttle_rate > 0
    error_message = "resolver_api_throttle_rate must be positive."
  }
}

variable "resolver_api_throttle_burst" {
  description = "Burst allowance on the gateway's API."
  type        = number
  default     = 50
  validation {
    condition     = var.resolver_api_throttle_burst >= 1
    error_message = "resolver_api_throttle_burst must be at least 1."
  }
}

variable "budget_limit_usd" {
  description = "Monthly account budget in USD. Notifies at 100% actual and 80% forecast. Alerting only — the resolver's spend caps are the concurrency and throttle knobs."
  type        = number
  default     = 500
  validation {
    condition     = var.budget_limit_usd > 0
    error_message = "budget_limit_usd must be positive."
  }
}

variable "budget_alert_email" {
  description = "Email subscribed to the budget + resolver-alarm SNS topic. Must be confirmed once, by hand, from the AWS confirmation mail. Empty leaves the topic unsubscribed — the alarm and budget still evaluate, nobody is told."
  type        = string
  default     = ""
  validation {
    condition     = var.budget_alert_email == "" || can(regex("^[^@[:space:]]+@[^@[:space:]]+\\.[a-zA-Z]{2,}$", var.budget_alert_email))
    error_message = "budget_alert_email must be an email address or empty."
  }
}

variable "github_owner" {
  description = "GitHub org owning the oxide repo."
  type        = string
  default     = "aztec-labs-eng"
}

variable "oxide_repo" {
  description = "Repo name (without owner) holding the per-version deploy workflow (assumes the scoped deploy role) and the plan-only infra CI (assumes ci-readonly)."
  type        = string
  default     = "oxide"
}

variable "state_bucket_name" {
  description = "Override for the dedicated state-backend bucket name. Default is oxide-infra-tfstate-<account-id>. Must match backend.s3.tf."
  type        = string
  default     = ""
}

variable "lock_table_name" {
  description = "DynamoDB lock table name. Must match backend.s3.tf."
  type        = string
  default     = "oxide-infra-tfstate-locks"
}

variable "state_kms_alias" {
  description = "Alias for the KMS key encrypting state objects. Must match backend.s3.tf kms_key_id."
  type        = string
  default     = "alias/oxide-infra-tfstate"
}

# ---------- Signing keys (see keys.tf) ----------

variable "key_provisioning_role_arn" {
  description = <<-EOT
    The role Terraform assumes in this account, and the only principal permitted to issue a grant
    carrying kms:Sign. Must retain kms:PutKeyPolicy — AWS's lockout safety check requires the
    principal calling it to be able to call it again.
  EOT
  type        = string
  default     = null
}

variable "key_admin_role_arns" {
  description = <<-EOT
    Roles permitted to administer signing keys; every other principal in the account is denied
    those actions by the key policy. An administrator can grant itself use of the key, so keep
    this list short.
  EOT
  type        = list(string)
  default     = []
}

variable "organization_id" {
  description = "Organization id for the key policy's PrincipalOrgID condition. Null omits it."
  type        = string
  default     = null
}

variable "human_signer_role_arns" {
  description = "Raw SSO role ARNs for the human path on non-A2 keys. A2 keys take declared signer ids instead."
  type        = list(string)
  default     = []
}

variable "key_step_up_mechanism" {
  description = <<-EOT
    How a human on the raw-ARN path proves step-up: `iam-mfa`, `principal-tag`, or `none`. Identity
    Center never populates aws:MultiFactorAuthPresent, so `iam-mfa` fails closed there —
    `principal-tag` reads an IdP-mapped session tag instead, unverified against the live tenant.
  EOT
  type        = string
  default     = "principal-tag"
}

variable "key_step_up_principal_tag" {
  description = "Session-tag key read by the `principal-tag` mechanism."
  type        = string
  default     = "AuthNMethod"
}

variable "grant_retiring_principal_arn" {
  description = "Principal permitted to retire a signing grant, so revocation needs no apply."
  type        = string
  default     = null
}
