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

variable "fleet_dns_enabled" {
  description = "Whether this deployment env's account DNS root publishes fleet certificate/zone/domain handles. Enables least-privilege per-version Route 53 writes."
  type        = bool
  default     = false
}

variable "public_eifs_enabled" {
  description = "Serve this deployment env's measured EIFs and their measurements to the public through CloudFront. Requires fleet_dns_enabled; the EIFs are at cdn.<fleet domain>/enclaves/."
  type        = bool
  default     = false
}

variable "geo_blocked_countries" {
  description = "ISO 3166-1 alpha-2 country codes blocked at every public ingress in this deployment env via AWS WAF."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for c in var.geo_blocked_countries : can(regex("^[A-Z]{2}$", c))])
    error_message = "each geo_blocked_countries entry must be a two-letter uppercase ISO 3166-1 alpha-2 code."
  }
}

variable "vpc_cidr" {
  description = "CIDR for the resolver VPC (data stores + gateway ENIs). Must not overlap the default VPC it peers with."
  type        = string
  default     = "10.20.0.0/16"
}

variable "resolver_gateway_reserved_concurrency" {
  description = "Reserved concurrency on the resolver gateway function. The primary spend cap: at most this many resolves prove at once, whatever load arrives. The apply only publishes it to SSM — the gateway stage script sets it on the function, so re-run the stage after changing it (the throttle, by contrast, applies immediately)."
  type        = number
  default     = 70
  validation {
    condition     = var.resolver_gateway_reserved_concurrency >= 1 && var.resolver_gateway_reserved_concurrency <= 200
    error_message = "resolver_gateway_reserved_concurrency must be between 1 and 200."
  }
}

variable "resolver_gateway_provisioned_concurrency" {
  description = "Provisioned concurrency (N) allocated on the resolver gateway's served Lambda version/alias, keeping N environments pre-initialized so almost all resolves skip the cold tail. Derived as ceil(rate × measured warm p50) + 2; default 14 at the pre-6-vCPU measurement, recompute after the 6 vCPU change lands. Published to SSM; the deploy stage applies it after alias cutover (see engineering-design-docs/resolver_gateway.md)."
  type        = number
  default     = 14
  validation {
    condition     = var.resolver_gateway_provisioned_concurrency >= 1 && floor(var.resolver_gateway_provisioned_concurrency) == var.resolver_gateway_provisioned_concurrency && var.resolver_gateway_provisioned_concurrency <= var.resolver_gateway_reserved_concurrency
    error_message = "resolver_gateway_provisioned_concurrency must be an integer between 1 and reserved concurrency."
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

variable "l1_observer_token_symbol" {
  description = "ERC-20 symbol of the portal token, as the L1 observer publishes it. The escrow-drop alarm needs it; empty skips that alarm."
  type        = string
  default     = ""
}

variable "slack_workspace_id" {
  description = "Slack workspace ID authorized in Amazon Q Developer in chat applications. Set it with slack_channel_id to deliver critical alerts to Slack. Empty disables Slack delivery."
  type        = string
  default     = ""
  validation {
    condition     = var.slack_workspace_id == "" || can(regex("^T[A-Z0-9]+$", var.slack_workspace_id))
    error_message = "slack_workspace_id must be empty or a Slack workspace ID that starts with T."
  }
}

variable "slack_channel_id" {
  description = "Slack channel ID for critical alerts. Set it with slack_workspace_id. Empty disables Slack delivery."
  type        = string
  default     = ""
  validation {
    condition     = var.slack_channel_id == "" || can(regex("^[CG][A-Z0-9]+$", var.slack_channel_id))
    error_message = "slack_channel_id must be empty or a Slack channel ID that starts with C or G."
  }
}

variable "alert_thresholds" {
  description = "Thresholds for operational alarms. Override only the values that must differ for an environment."
  type = object({
    public_endpoint_unavailable_minutes       = optional(number, 15)
    resolver_failure_count                    = optional(number, 3)
    resolver_failure_window_minutes           = optional(number, 5)
    resolver_slow_latency_ms                  = optional(number, 25000)
    resolver_slow_duration_minutes            = optional(number, 15)
    resolver_slow_window_minutes              = optional(number, 5)
    watcher_stall_minutes                     = optional(number, 15)
    watcher_missing_minutes                   = optional(number, 15)
    watcher_broadcast_failure_count           = optional(number, 15)
    watcher_broadcast_failure_window_minutes  = optional(number, 5)
    collector_missing_minutes                 = optional(number, 15)
    labs_relayer_missing_minutes              = optional(number, 15)
    tee_unavailable_minutes                   = optional(number, 15)
    tee_failure_count                         = optional(number, 5)
    tee_failure_window_minutes                = optional(number, 5)
    resolver_lambda_error_count               = optional(number, 3)
    resolver_lambda_throttle_count            = optional(number, 1)
    resolver_lambda_diagnostic_window_minutes = optional(number, 15)
    l1_observer_deposit_subsidy_low_tokens    = optional(number, 25)
    l1_observer_withdrawal_subsidy_low_tokens = optional(number, 5)
    l1_observer_fpc_funder_bounty_tokens      = optional(number, 1)
    l1_observer_fpc_funder_bounty_minutes     = optional(number, 60)
    l1_observer_escrow_drop_tokens            = optional(number, 5000)
    l1_observer_missing_minutes               = optional(number, 20)
    l1_observer_error_count                   = optional(number, 2)
    l1_observer_check_failure_minutes         = optional(number, 30)
    l1_observer_check_failure_count           = optional(number, 2)
  })
  default = {}

  validation {
    condition = alltrue([
      for value in values(var.alert_thresholds) : value > 0 && floor(value) == value
    ])
    error_message = "Every alert threshold must be a positive whole number."
  }

  validation {
    condition     = var.alert_thresholds.resolver_slow_duration_minutes % var.alert_thresholds.resolver_slow_window_minutes == 0
    error_message = "resolver_slow_duration_minutes must be a multiple of resolver_slow_window_minutes."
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

variable "global_otel_endpoint" {
  description = "OTLP/HTTP base URL of the global Aztec collector. Null disables global metrics forwarding for this env. Requires the operator-created SSM parameter /oxide/<env>/secrets/global-otel-api-key."
  type        = string
  default     = null
}
