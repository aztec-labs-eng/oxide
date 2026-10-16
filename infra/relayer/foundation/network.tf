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

# The env's OTel collector, published by the root.
data "aws_ssm_parameter" "otel_collector_endpoint" {
  name = "${local.ssm_prefix}/shared/otel/collector-endpoint"
}

data "aws_ssm_parameter" "otel_collector_security_group_id" {
  name = "${local.ssm_prefix}/shared/otel/collector-security-group-id"
}

# The env's log forwarder from infra/log-forwarder, or null when the env has none.
data "aws_ssm_parameters_by_path" "otel" {
  path = "${local.ssm_prefix}/shared/otel"
}

locals {
  log_forwarder_arn = lookup(zipmap(data.aws_ssm_parameters_by_path.otel.names, nonsensitive(data.aws_ssm_parameters_by_path.otel.values)), "${local.ssm_prefix}/shared/otel/log-forwarder-arn", null)
}

resource "aws_vpc_security_group_egress_rule" "relayer_to_otel_collector" {
  security_group_id            = aws_security_group.relayer.id
  referenced_security_group_id = data.aws_ssm_parameter.otel_collector_security_group_id.insecure_value
  ip_protocol                  = "tcp"
  from_port                    = 4318
  to_port                      = 4318
}
