provider "aws" {
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { "oxide:deployment-env" = var.deployment_env }
  }
}

variable "account_id" { type = string }
variable "deployment_env" { type = string }
variable "generation" {
  type    = string
  default = ""
}
variable "gateway_image" { type = string }
variable "gateway_environment" {
  type      = map(string)
  sensitive = true
}
variable "kms_key_arn" { type = string }
variable "gateway_memory_mb" { type = number }
variable "gateway_timeout_seconds" { type = number }
variable "gateway_concurrency" { type = number }
variable "gateway_provisioned_concurrency" {
  type    = number
  default = 0
}
# Empty = no gateway host. Otherwise the EC2 type of the host that serves resolves ahead of the Lambda gateway.
variable "gateway_host_instance_type" {
  type    = string
  default = ""
}

resource "terraform_data" "ownership" {
  input = { schema = 1, environment = var.deployment_env, generation = var.generation }
}

data "aws_ssm_parameters_by_path" "host" {
  path = "${local.bootstrap_prefix}/svc-host"
}

data "aws_ssm_parameters_by_path" "gateway" {
  path = "${local.bootstrap_prefix}/resolver-gateway"
}

data "aws_ssm_parameters_by_path" "gateway_host" {
  path = "${local.bootstrap_prefix}/gateway-host"
}

locals {
  bootstrap_prefix = var.generation == "" ? "/oxide/${var.deployment_env}/shared" : "/oxide/${var.deployment_env}/generations/${var.generation}"
  service_name     = var.generation == "" ? "oxide-svc-${var.deployment_env}-host" : "oxide-svc-${var.deployment_env}-${var.generation}-host"
  host             = zipmap([for name in data.aws_ssm_parameters_by_path.host.names : basename(name)], nonsensitive(data.aws_ssm_parameters_by_path.host.values))
  gateway          = zipmap([for name in data.aws_ssm_parameters_by_path.gateway.names : basename(name)], nonsensitive(data.aws_ssm_parameters_by_path.gateway.values))
  gateway_host     = zipmap([for name in data.aws_ssm_parameters_by_path.gateway_host.names : basename(name)], nonsensitive(data.aws_ssm_parameters_by_path.gateway_host.values))
  gw_host_name     = var.generation == "" ? "oxide-gw-${var.deployment_env}-host" : "oxide-gw-${var.deployment_env}-${var.generation}-host"
}

data "aws_launch_template" "host" {
  id = local.host["launch-template-id"]
}

resource "aws_instance" "services" {
  depends_on = [terraform_data.ownership]
  user_data  = base64decode(data.aws_launch_template.host.user_data)
  launch_template {
    id      = data.aws_launch_template.host.id
    version = tostring(data.aws_launch_template.host.default_version)
  }
  tags = {
    Name         = local.service_name
    "oxide:tier" = "svc-host"
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_eip_association" "services" {
  allocation_id = local.host["eip-allocation-id"]
  instance_id   = aws_instance.services.id
}

# The gateway host launches from the service host's template, which already holds the gateway's secrets, ECR, and
# SSM access, and admits CloudFront to the resolver port. Only the instance type is larger.
resource "aws_instance" "gateway_host" {
  count      = var.gateway_host_instance_type != "" ? 1 : 0
  depends_on = [terraform_data.ownership]
  user_data  = base64decode(data.aws_launch_template.host.user_data)
  launch_template {
    id      = data.aws_launch_template.host.id
    version = tostring(data.aws_launch_template.host.default_version)
  }
  instance_type = var.gateway_host_instance_type
  tags = {
    Name         = local.gw_host_name
    "oxide:tier" = "svc-host"
  }
  lifecycle {
    precondition {
      condition     = contains(keys(local.gateway_host), "eip-allocation-id")
      error_message = "Add this generation to the bootstrap gateway_hosts and apply the bootstrap first."
    }
  }
}

resource "aws_eip_association" "gateway_host" {
  count         = var.gateway_host_instance_type != "" ? 1 : 0
  allocation_id = local.gateway_host["eip-allocation-id"]
  instance_id   = aws_instance.gateway_host[0].id
}

resource "aws_lambda_function" "gateway" {
  depends_on                     = [terraform_data.ownership]
  function_name                  = local.gateway["function-name"]
  role                           = local.gateway["execution-role-arn"]
  package_type                   = "Image"
  image_uri                      = var.gateway_image
  memory_size                    = var.gateway_memory_mb
  timeout                        = var.gateway_timeout_seconds
  kms_key_arn                    = var.kms_key_arn
  reserved_concurrent_executions = var.gateway_concurrency
  architectures                  = ["x86_64"]
  publish                        = true
  vpc_config {
    subnet_ids         = split(",", local.gateway["subnet-ids"])
    security_group_ids = [local.gateway["security-group-id"]]
  }
  environment { variables = var.gateway_environment }
}

# The API integration targets this alias.
resource "aws_lambda_alias" "gateway_live" {
  name             = "live"
  function_name    = aws_lambda_function.gateway.function_name
  function_version = aws_lambda_function.gateway.version
}

# Initialized environments on the `live` alias, so a burst does not wait for cold starts.
resource "aws_lambda_provisioned_concurrency_config" "gateway_live" {
  count                             = var.gateway_provisioned_concurrency > 0 ? 1 : 0
  function_name                     = aws_lambda_function.gateway.function_name
  qualifier                         = aws_lambda_alias.gateway_live.name
  provisioned_concurrent_executions = var.gateway_provisioned_concurrency
}

resource "aws_lambda_permission" "gateway_api" {
  statement_id  = "apigateway-invoke-live"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.gateway.function_name
  qualifier     = aws_lambda_alias.gateway_live.name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${local.gateway["api-execution-arn"]}/*/*"
}

output "service_instance_id" { value = aws_instance.services.id }
output "gateway_function_name" { value = aws_lambda_function.gateway.function_name }
output "gateway_host_instance_id" { value = one(aws_instance.gateway_host[*].id) }
