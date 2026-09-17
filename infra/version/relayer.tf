variable "manage_relayer" {
  type    = bool
  default = false
}

data "aws_ssm_parameter" "relayer_launch_template" {
  count = var.manage_relayer ? 1 : 0
  name  = "/oxide/${var.deployment_env}/shared/relayer-host/launch-template-id"
}

data "aws_launch_template" "relayer" {
  count = var.manage_relayer ? 1 : 0
  id    = data.aws_ssm_parameter.relayer_launch_template[0].value
}

resource "aws_instance" "relayer" {
  count      = var.manage_relayer ? 1 : 0
  depends_on = [terraform_data.ownership]
  user_data  = base64decode(data.aws_launch_template.relayer[0].user_data)

  launch_template {
    id      = data.aws_launch_template.relayer[0].id
    version = tostring(data.aws_launch_template.relayer[0].default_version)
  }

  tags = {
    Name         = "oxide-relayer-${var.deployment_env}-${var.version_name}-host"
    "oxide:tier" = "relayer-host"
  }

  lifecycle {
    prevent_destroy = true
  }
}

output "relayer_instance_id" {
  value = var.manage_relayer ? try(aws_instance.relayer[0].id, null) : null
}
