data "aws_caller_identity" "current" {}

data "aws_ssm_parameter" "network" {
  name = "/oxide/${var.environment}/shared/network"
}

locals {
  network = nonsensitive(jsondecode(data.aws_ssm_parameter.network.value))
}

resource "terraform_data" "network_guard" {
  input = local.network.vpc_id
  lifecycle {
    precondition {
      condition     = local.network.environment == var.environment && local.network.account_id == data.aws_caller_identity.current.account_id && local.network.region == var.aws_region
      error_message = "Shared network account or Region differs from the relayer target."
    }
  }
}

resource "aws_security_group" "relayer" {
  name   = "${local.name}-host"
  vpc_id = local.network.vpc_id
  dynamic "egress" {
    for_each = var.egress_tcp_ports
    content {
      from_port   = egress.value
      to_port     = egress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
  tags = { Name = "${local.name}-host" }
}
