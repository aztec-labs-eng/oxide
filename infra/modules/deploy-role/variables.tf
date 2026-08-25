variable "role_name" {
  description = "Existing deploy role name (env-bound, e.g. oxide-deploy-staging). The role and boundary are owned by the bootstrap core state."
  type        = string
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

variable "ssm_path_prefixes" {
  description = "Writable SSM prefixes without trailing slashes."
  type        = list(string)
  validation {
    condition     = length(var.ssm_path_prefixes) > 0 && alltrue([for p in var.ssm_path_prefixes : can(regex("^/oxide/[a-z][a-z0-9-]{1,30}(/[a-z][a-z0-9-]{1,30})?$", p))])
    error_message = "each ssm_path_prefixes entry must look like /oxide/<env> or /oxide/<env>/<layer> (no trailing slash)."
  }
}

variable "readonly_ssm_parameter_arns" {
  description = "Individually readable cross-layer SSM parameter ARNs."
  type        = list(string)
  default     = []
}

variable "secret_names" {
  description = "Readable Secrets Manager names without AWS suffixes."
  type        = list(string)
  validation {
    condition     = alltrue([for n in var.secret_names : can(regex("^oxide/[a-z][a-z0-9-]{1,30}/[a-z0-9-]+$", n))])
    error_message = "each secret_names entry must look like oxide/<env>/<name>."
  }
}

variable "ecr_repository_arns" {
  description = "ARNs of the ECR repositories the role can push to / pull from."
  type        = list(string)
}

variable "readonly_ecr_repository_arns" {
  description = "Additional ECR repository ARNs the role may inspect but never push to."
  type        = list(string)
  default     = []
}

variable "manifest_bucket_arn" {
  description = "ARN of the env manifest S3 bucket."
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

variable "builder_role_arn" {
  description = "ARN of the throwaway remote-builder role the deploy role may PassRole to EC2."
  type        = string
  default     = ""
}

variable "fleet_bucket_arn" {
  description = "ARN of the TEE fleet EIF artifacts bucket."
  type        = string
  default     = ""
}

variable "router_task_role_arn" {
  description = "PassRole target for the fleet router task."
  type        = string
  default     = ""
}

variable "router_execution_role_arn" {
  description = "PassRole target for fleet router execution."
  type        = string
  default     = ""
}

variable "registrar_role_arn" {
  description = "PassRole target for the fleet registrar."
  type        = string
  default     = ""
}

variable "deploy_ledger_table_arn" {
  description = "DynamoDB deploy-ledger table the deploy CLI claims irreversible tasks in."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:dynamodb:[a-z0-9-]+:[0-9]{12}:table/oxide-deploy-ledger-[a-z][a-z0-9-]{1,30}$", var.deploy_ledger_table_arn))
    error_message = "deploy_ledger_table_arn must be the ARN of an oxide-deploy-ledger-<env> table."
  }
}

variable "kms_key_arn" {
  description = "CMK for S3, Secrets Manager, and ECR access."
  type        = string
}

variable "state_bucket_arn" {
  description = "Shared Terraform state bucket ARN; empty disables state access."
  type        = string
  default     = ""
}

variable "state_key_prefix" {
  description = "Writable state key prefix without leading or trailing slashes."
  type        = string
  default     = ""
  validation {
    condition     = var.state_key_prefix == "" || can(regex("^[a-z0-9][a-z0-9/-]*[a-z0-9]$", var.state_key_prefix))
    error_message = "state_key_prefix must have no leading or trailing slash."
  }
}

variable "fleet_route53_zone_arn" {
  description = "Hosted zone the per-version fleet A records live in. Empty grants no Route 53 record writes."
  type        = string
  default     = ""

  validation {
    condition     = var.fleet_route53_zone_arn == "" || can(regex("^arn:aws:route53:::hostedzone/[A-Z0-9]+$", var.fleet_route53_zone_arn))
    error_message = "fleet_route53_zone_arn must be empty or an AWS Route 53 hosted-zone ARN."
  }
}
