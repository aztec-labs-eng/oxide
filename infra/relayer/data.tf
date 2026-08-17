# Account and region come from infra/relayer/envs.json — the relayer is a deployable in its own
# right, so it reads its own file. `_comment` is skipped so the file can document itself.
locals {
  env_config = jsondecode(file("${path.module}/envs.json"))[var.env_name]
  account_id = local.env_config.account_id
  region     = local.env_config.region
}

locals {
  ssm_prefix = "/oxide/${var.env_name}/relayer"
}

# The shared launch template comes from SSM rather than the bootstrap's state: the published name is
# the contract. `insecure_value` because it is a plain String handle, which keeps plan output readable.
data "aws_ssm_parameter" "relayer_host_launch_template_id" {
  name = "${local.ssm_prefix}/host/launch-template-id"
}
