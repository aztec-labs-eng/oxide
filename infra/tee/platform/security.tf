resource "aws_security_group" "router" {
  name_prefix = "${local.name}-router-"
  vpc_id      = local.network.vpc_id
  tags        = { Name = "${local.name}-router" }
}

resource "aws_vpc_security_group_egress_rule" "router_to_host" {
  security_group_id            = aws_security_group.router.id
  referenced_security_group_id = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = var.host_proxy_port
  to_port                      = var.host_proxy_port
}

resource "aws_vpc_security_group_egress_rule" "router_to_endpoints" {
  security_group_id            = aws_security_group.router.id
  referenced_security_group_id = local.network.endpoint_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_security_group_egress_rule" "router_to_dynamodb" {
  security_group_id = aws_security_group.router.id
  prefix_list_id    = data.aws_prefix_list.dynamodb.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "router_to_s3" {
  security_group_id = aws_security_group.router.id
  prefix_list_id    = data.aws_prefix_list.s3.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "router_to_otel_collector" {
  security_group_id            = aws_security_group.router.id
  referenced_security_group_id = data.aws_ssm_parameter.otel_collector_security_group_id.insecure_value
  ip_protocol                  = "tcp"
  from_port                    = 4318
  to_port                      = 4318
}

resource "aws_security_group" "registrar" {
  name_prefix = "${local.name}-registrar-"
  vpc_id      = local.network.vpc_id
  tags        = { Name = "${local.name}-registrar" }
}

resource "aws_vpc_security_group_egress_rule" "registrar_to_host" {
  security_group_id            = aws_security_group.registrar.id
  referenced_security_group_id = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = var.host_proxy_port
  to_port                      = var.host_proxy_port
}

resource "aws_vpc_security_group_egress_rule" "registrar_https" {
  for_each          = var.registrar_rpc_cidrs
  security_group_id = aws_security_group.registrar.id
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "Dev L1/L2 RPC HTTPS via service NAT"
}

resource "aws_vpc_security_group_egress_rule" "registrar_crs_http" {
  for_each          = var.registrar_rpc_cidrs
  security_group_id = aws_security_group.registrar.id
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  description       = "Aztec prover CRS download via service NAT"
}

resource "aws_vpc_security_group_egress_rule" "registrar_to_endpoints" {
  security_group_id            = aws_security_group.registrar.id
  referenced_security_group_id = local.network.endpoint_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_security_group_egress_rule" "registrar_to_dynamodb" {
  security_group_id = aws_security_group.registrar.id
  prefix_list_id    = data.aws_prefix_list.dynamodb.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "registrar_to_s3" {
  security_group_id = aws_security_group.registrar.id
  prefix_list_id    = data.aws_prefix_list.s3.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "registrar_to_otel_collector" {
  security_group_id            = aws_security_group.registrar.id
  referenced_security_group_id = data.aws_ssm_parameter.otel_collector_security_group_id.insecure_value
  ip_protocol                  = "tcp"
  from_port                    = 4318
  to_port                      = 4318
}

resource "aws_security_group" "host" {
  name_prefix = "${local.name}-host-"
  vpc_id      = local.network.vpc_id
  tags        = { Name = "${local.name}-host" }
}

resource "aws_vpc_security_group_ingress_rule" "host_from_router" {
  security_group_id            = aws_security_group.host.id
  referenced_security_group_id = aws_security_group.router.id
  ip_protocol                  = "tcp"
  from_port                    = var.host_proxy_port
  to_port                      = var.host_proxy_port
}

resource "aws_vpc_security_group_ingress_rule" "host_from_registrar" {
  security_group_id            = aws_security_group.host.id
  referenced_security_group_id = aws_security_group.registrar.id
  ip_protocol                  = "tcp"
  from_port                    = var.host_proxy_port
  to_port                      = var.host_proxy_port
}

resource "aws_vpc_security_group_egress_rule" "host_to_s3" {
  security_group_id = aws_security_group.host.id
  prefix_list_id    = data.aws_prefix_list.s3.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "host_to_endpoints" {
  security_group_id            = aws_security_group.host.id
  referenced_security_group_id = local.network.endpoint_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
