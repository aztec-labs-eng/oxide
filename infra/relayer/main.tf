
module "account" {
  source     = "../modules/oxide-account"
  account_id = local.account_id
  env_name   = var.env_name
}

resource "aws_instance" "relayer" {
  # checkov:skip=CKV_AWS_135:The shared launch template enables EBS optimization.
  # checkov:skip=CKV_AWS_126:Relayer metrics replace detailed EC2 monitoring.

  launch_template {
    id      = data.aws_ssm_parameter.relayer_host_launch_template_id.insecure_value
    version = "$Latest"
  }

  tags = {
    Name         = "oxide-relayer-${var.env_name}-${var.version_name}-host"
    "oxide:tier" = "relayer-host"
  }

  lifecycle {
    ignore_changes = [launch_template]
  }
}
