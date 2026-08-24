locals {
  env_config = yamldecode(file("${path.module}/../environments.yaml")).environments[var.env_name].aws
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

locals {
  ssm_prefix = "/oxide/${var.env_name}/relayer"
}

data "aws_ssm_parameter" "relayer_host_launch_template_id" {
  name = "${local.ssm_prefix}/host/launch-template-id"
}
