module "tee_ami" {
  source   = "../../../../modules/tee-ami"
  env_name = var.env_name
  region   = local.region
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "shared/tee-host/ami" = {
      description = "Baked TEE host AMI."
      value       = module.tee_ami.host_ami_id
    }
  }
}
