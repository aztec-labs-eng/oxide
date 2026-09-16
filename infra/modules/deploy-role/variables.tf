variable "name" {
  description = "Role key. The actual role name is `oxide-<name>`; the boundary is `oxide-<name>-boundary`."
  type        = string
  default     = "deploy"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}[a-z0-9]$", var.name))
    error_message = "name must be lowercase, start with a letter, 2-32 chars (letters/digits/hyphen)."
  }
}

variable "description" {
  description = "Human-readable role description. Shows up in CloudTrail and the SSO portal."
  type        = string
  default     = "Scoped per-version deploy role. No IAM-write, no terraform-admin."
}

variable "account_id" {
  description = "12-digit AWS account ID this role lives in. Used to construct resource ARNs."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Region used to construct SSM / Secrets Manager / EC2 ARNs."
  type        = string
  default     = "us-east-1"
}

variable "oidc_provider_arn" {
  description = "ARN of the GitHub Actions OIDC provider this role trusts."
  type        = string
}

variable "subject_patterns" {
  description = "OIDC `sub` claim patterns (StringLike) the deploy workflow presents. Never a bare wildcard tail (`:*`)."
  type        = list(string)
  validation {
    condition     = length(var.subject_patterns) > 0
    error_message = "subject_patterns must list at least one OIDC subject."
  }
  validation {
    condition     = alltrue([for p in var.subject_patterns : !endswith(p, ":*")])
    error_message = "subject_patterns must not end in a bare wildcard `:*` (lets fork PRs assume the role)."
  }
}

variable "ssm_path_prefix" {
  description = "SSM parameter path prefix the role can read/write, without trailing slash (e.g. `/oxide/dev`). Expands to `<prefix>/*`."
  type        = string
  validation {
    condition     = can(regex("^/oxide/[a-z][a-z0-9-]{1,30}$", var.ssm_path_prefix))
    error_message = "ssm_path_prefix must look like /oxide/<deployment-env> (no trailing slash)."
  }
}

variable "secrets_name_prefix" {
  description = "Secrets Manager name prefix the role can read, without trailing slash (e.g. `oxide/dev`). Expands to `<prefix>/*`."
  type        = string
  validation {
    condition     = can(regex("^oxide/[a-z][a-z0-9-]{1,30}$", var.secrets_name_prefix))
    error_message = "secrets_name_prefix must look like oxide/<deployment-env> (no trailing slash)."
  }
}

variable "ecr_repository_arns" {
  description = "ARNs of the ECR repositories the role can push to / pull from."
  type        = list(string)
}

variable "manifest_bucket_arn" {
  description = "ARN of the deployment-env manifest S3 bucket."
  type        = string
}

variable "cloudfront_distribution_arns" {
  description = "CloudFront distribution ARNs the role can invalidate."
  type        = list(string)
}

variable "host_role_arn" {
  description = "ARN of the EC2 host role the deploy role may PassRole to ec2.amazonaws.com."
  type        = string
}

variable "launch_template_arn" {
  description = "ARN of the shared TEE host launch template, or \"\" when nothing launches from it."
  type        = string
  default     = ""
}

variable "service_host_role_arn" {
  description = "ARN of the off-chain-service EC2 host role the deploy role may PassRole to ec2.amazonaws.com. Empty = service hosts not provisioned in this env."
  type        = string
  default     = ""
}

variable "service_launch_template_arn" {
  description = "ARN of the service-host launch template the role launches service instances from. Empty = service hosts not provisioned in this env."
  type        = string
  default     = ""
}

variable "relayer_host_role_arn" {
  description = "ARN of the per-version relayer EC2 host role the deploy role may PassRole to ec2.amazonaws.com. Empty = relayer hosts not provisioned in this env."
  type        = string
  default     = ""
}

variable "relayer_launch_template_arn" {
  description = "ARN of the relayer-host launch template the role launches per-version relayer instances from. Empty = relayer hosts not provisioned in this env."
  type        = string
  default     = ""
}

variable "fleet_enabled" {
  description = "Whether the env provisions the TEE fleet substrate. Must be a plan-time literal (it gates the fleet inline policy's count); when true, every fleet_* ARN below must be set."
  type        = bool
  default     = false
}

variable "fleet_bucket_arn" {
  description = "ARN of the TEE fleet EIF artifacts bucket. Required when fleet_enabled."
  type        = string
  default     = ""
}

variable "fleet_route53_zone_arn" {
  description = "ARN of the public hosted zone where the fleet deploy may manage per-version A records. Empty disables fleet DNS writes."
  type        = string
  default     = ""

  validation {
    condition     = var.fleet_route53_zone_arn == "" || can(regex("^arn:aws:route53:::hostedzone/[A-Z0-9]+$", var.fleet_route53_zone_arn))
    error_message = "fleet_route53_zone_arn must be empty or an AWS Route 53 hosted-zone ARN."
  }
}

variable "tfstate_bucket_arn" {
  description = "ARN of the oxide-infra Terraform state bucket. The role reads and writes the per-version fleet states under tfstate_key_prefix. Required when fleet_enabled."
  type        = string
  default     = ""
}

variable "tfstate_key_prefix" {
  description = "Key prefix of the per-version fleet states inside tfstate_bucket_arn, without a trailing slash (e.g. `oxide-infra/dev/versions`)."
  type        = string
  default     = ""
  validation {
    condition     = var.tfstate_key_prefix == "" || can(regex("^[A-Za-z0-9._/-]+[A-Za-z0-9._-]$", var.tfstate_key_prefix))
    error_message = "tfstate_key_prefix must be a key prefix without a leading or trailing slash."
  }
}

variable "tfstate_kms_key_arn" {
  description = "ARN of the CMK that encrypts the oxide-infra Terraform state bucket. Required when fleet_enabled."
  type        = string
  default     = ""
}

variable "router_task_role_arn" {
  description = "ARN of the fleet router ECS task role the deploy role may PassRole to ecs-tasks.amazonaws.com. Required when fleet_bucket_arn is set."
  type        = string
  default     = ""
}

variable "router_execution_role_arn" {
  description = "ARN of the fleet router ECS execution role the deploy role may PassRole to ecs-tasks.amazonaws.com. Required when fleet_bucket_arn is set."
  type        = string
  default     = ""
}

variable "registrar_role_arn" {
  description = "ARN of the fleet registrar Lambda role the deploy role may PassRole to lambda.amazonaws.com. Required when fleet_bucket_arn is set."
  type        = string
  default     = ""
}

variable "resolver_gateway_execution_role_arn" {
  description = "ARN of the resolver gateway's Lambda execution role the deploy role may PassRole to lambda.amazonaws.com, gating the grants that let the deploy create/update the gateway function. Empty = no gateway in this env."
  type        = string
  default     = ""
}

variable "l1_observer_execution_role_arn" {
  description = "ARN of the L1 observer Lambda execution role. The deploy role may pass it only to Lambda."
  type        = string
  default     = ""
}

variable "kms_key_arn" {
  description = "ARN of the app CMK used for S3 SSE-KMS writes, Secrets Manager reads, and ECR encryption."
  type        = string
}

variable "max_session_seconds" {
  description = "Maximum session duration in seconds. Default 3600 (1h)."
  type        = number
  default     = 3600
  validation {
    condition     = var.max_session_seconds >= 3600 && var.max_session_seconds <= 43200
    error_message = "max_session_seconds must be between 3600 (1h) and 43200 (12h)."
  }
}

variable "tags" {
  description = "Tags to apply to the role and boundary policy."
  type        = map(string)
  default     = {}
}

variable "generation_gateway_execution_role_arns" {
  type    = list(string)
  default = []
}
