data "aws_ssm_parameter" "tee_host_ami" {
  name = "/oxide/substrate/tee-host/ami-id"
}

data "aws_ami" "tee_host" {
  owners      = ["self"]
  most_recent = false

  filter {
    name   = "image-id"
    values = [data.aws_ssm_parameter.tee_host_ami.value]
  }

  filter {
    name   = "state"
    values = ["available"]
  }
}

# The old environment-owned module tracked one already-published AMI. Forget that image during the
# substrate migration instead of deregistering it; the obsolete recipe, component, and baker role
# can still be destroyed normally. Existing hosts keep running and the prior AMI remains rollbackable.
removed {
  from = module.tee_ami.aws_imagebuilder_image.host

  lifecycle {
    destroy = false
  }
}

module "shared_config" {
  source   = "../../../../modules/ssm-params"
  env_name = var.env_name
  parameters = {
    "shared/tee-host/ami" = {
      description = "Approved shared regional TEE host AMI."
      value       = data.aws_ami.tee_host.id
    }
  }
}
