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

resource "terraform_data" "ownership" {
  input = { schema = 1, environment = var.deployment_env, generation = var.generation }
}

data "aws_ssm_parameters_by_path" "host" {
  path = "${local.bootstrap_prefix}/svc-host"
}

locals {
  bootstrap_prefix = var.generation == "" ? "/oxide/${var.deployment_env}/shared" : "/oxide/${var.deployment_env}/generations/${var.generation}"
  service_name     = var.generation == "" ? "oxide-svc-${var.deployment_env}-host" : "oxide-svc-${var.deployment_env}-${var.generation}-host"
  host             = zipmap([for name in data.aws_ssm_parameters_by_path.host.names : basename(name)], nonsensitive(data.aws_ssm_parameters_by_path.host.values))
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

output "service_instance_id" { value = aws_instance.services.id }
