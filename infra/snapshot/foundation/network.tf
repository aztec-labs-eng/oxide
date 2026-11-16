data "aws_caller_identity" "current" {}

locals {
  ssm_prefix = "${jsondecode(file("${path.module}/../../../environments/profiles/${var.environment}.json")).ssmRoot}/${var.environment}"
}

data "aws_ssm_parameter" "network" {
  name = "${local.ssm_prefix}/shared/network"
}

locals {
  network = nonsensitive(jsondecode(data.aws_ssm_parameter.network.value))
}

resource "terraform_data" "network_guard" {
  input = local.network.vpc_id
  lifecycle {
    precondition {
      condition     = local.network.environment == var.environment && local.network.account_id == data.aws_caller_identity.current.account_id && local.network.region == var.aws_region
      error_message = "Shared network account or Region differs from the snapshot target."
    }
  }
}

resource "aws_security_group" "host" {
  name   = "${local.name}-host"
  vpc_id = local.network.vpc_id
  egress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = { Name = "${local.name}-host" }
}
