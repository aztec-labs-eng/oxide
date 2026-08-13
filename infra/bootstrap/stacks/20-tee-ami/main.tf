module "tee_ami" {
  source              = "../../../modules/tee-ami"
  deployment_env_name = var.deployment_env_name
  region              = var.region
}

module "shared_config" {
  source              = "../../../modules/ssm-params"
  deployment_env_name = var.deployment_env_name
  parameters = {
    "shared/tee-host/ami" = {
      description = "Baked TEE host AMI."
      value       = module.tee_ami.host_ami_id
    }
  }
}
