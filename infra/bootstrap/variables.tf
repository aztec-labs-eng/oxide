# Defaults target the dev account (694559095512). Apply to another account/env
# by passing `-var-file=envs/<env>.tfvars` and matching the backend key.

variable "account_id" {
  description = "12-digit AWS account ID this bootstrap targets. One account per env."
  type        = string
  default     = "694559095512"
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "env_name" {
  description = "Logical env name (dev | staging | prod). Drives resource naming, SSM/secret prefixes, and OIDC subjects."
  type        = string
  default     = "dev"
  validation {
    condition     = contains(["dev", "staging", "prod"], var.env_name)
    error_message = "env_name must be one of dev, staging, prod."
  }
}

variable "region" {
  description = "Primary region. us-east-1 is required — CloudFront ACM certs must live there and the stack is pinned to it."
  type        = string
  default     = "us-east-1"
}

variable "l1_chain_id" {
  description = "L1 chain id this env's portals bind to (1 = Ethereum mainnet, 11155111 = Sepolia, 31337 = local anvil). Published to /oxide/<env>/l1/chain-id."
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

variable "resolver_url_backend" {
  description = "Which backend `shared/resolver-service-url` (and so the on-chain resolver record) points at: `cdn` (the single-host service) or `lambda` (the elastic gateway). Flipping to lambda is the cutover; see deploy/prod-runbook.md for its ordering constraints."
  type        = string
  default     = "cdn"
  validation {
    condition     = contains(["cdn", "lambda"], var.resolver_url_backend)
    error_message = "resolver_url_backend must be cdn or lambda."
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

# ---------- Signing keys (prod only; see keys.tf) ----------
#
# All default to "no signing keys managed here", which is the state of every env whose
# keys/<env>.keys.yaml does not exist. keys.tf fails the plan if a manifest provisions keys while
# the first two are still unset.

variable "key_provisioning_role_arn" {
  description = <<-EOT
    The role Terraform assumes in this account. The only principal permitted to issue a grant that
    carries kms:Sign, so signing authority is conferred through a reviewed plan and not by hand.

    It must retain kms:PutKeyPolicy: AWS's lockout safety check requires the principal calling
    PutKeyPolicy to be able to call it again.
  EOT
  type        = string
  default     = null
}

variable "key_admin_role_arns" {
  description = <<-EOT
    Roles permitted to administer signing keys — policy changes, grants, deletion scheduling,
    material import. Every other principal in the account is denied those actions by the key policy.

    This is the list of people who could become signers if they chose to; AWS documents that a key
    administrator can grant itself use of the key. Keep it short.
  EOT
  type        = list(string)
  default     = []
}

variable "human_signer_role_arns" {
  description = "SSO permission-set role ARNs allowed to sign, via an AllowSignByHumans statement carrying the step-up condition. Empty means no human path at all."
  type        = list(string)
  default     = []
}

variable "key_step_up_mechanism" {
  description = <<-EOT
    How a human proves step-up authentication: `iam-mfa`, `principal-tag`, or `none`.

    Our SSO is IAM Identity Center, and AWS does not populate aws:MultiFactorAuthPresent for
    Identity Center principals — `iam-mfa` emits a statement that never matches, so the human path
    fails closed. `principal-tag` reads an attribute mapped from the IdP onto a session tag, which
    is the documented Identity Center route.

    UNVERIFIED against the live tenant. Confirm the attribute is actually set before a key that
    matters depends on it; a tag that is never populated also fails closed.
  EOT
  type        = string
  default     = "principal-tag"

  validation {
    condition     = contains(["iam-mfa", "principal-tag", "none"], var.key_step_up_mechanism)
    error_message = "key_step_up_mechanism must be iam-mfa, principal-tag or none."
  }
}

variable "key_step_up_principal_tag" {
  description = "Session tag proving step-up authentication, when the mechanism is principal-tag."
  type        = object({ key = string, value = string })
  default     = { key = "authnContext", value = "mfa" }
}

variable "organization_id" {
  description = "AWS Organizations id. When set, kms:Sign is denied outside the organization, containing the grant path."
  type        = string
  default     = null
}

variable "grant_retiring_principal_arn" {
  description = "Principal permitted to retire signing grants, i.e. revoke access during an incident without an apply."
  type        = string
  default     = null
}
