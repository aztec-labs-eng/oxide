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
      error_message = "Shared network account or Region differs from the resolver target."
    }
  }
}

resource "aws_security_group" "gateway" {
  name   = "${local.name}-gateway"
  vpc_id = local.network.vpc_id
}
resource "aws_security_group" "watcher" {
  name   = "${local.name}-watcher"
  vpc_id = local.network.vpc_id
}
resource "aws_security_group" "proxy" {
  name   = "${local.name}-proxy"
  vpc_id = local.network.vpc_id
}
resource "aws_security_group" "db" {
  name   = "${local.name}-db"
  vpc_id = local.network.vpc_id
}
resource "aws_security_group" "valkey" {
  name   = "${local.name}-valkey"
  vpc_id = local.network.vpc_id
}
resource "aws_security_group" "bootstrap" {
  name   = "${local.name}-bootstrap"
  vpc_id = local.network.vpc_id
}

resource "aws_vpc_security_group_egress_rule" "https" {
  for_each          = { gateway = aws_security_group.gateway.id, watcher = aws_security_group.watcher.id, bootstrap = aws_security_group.bootstrap.id }
  security_group_id = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}
resource "aws_vpc_security_group_egress_rule" "app_proxy" {
  for_each                     = { gateway = aws_security_group.gateway.id, watcher = aws_security_group.watcher.id }
  security_group_id            = each.value
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.proxy.id
}
resource "aws_vpc_security_group_ingress_rule" "proxy_app" {
  for_each                     = { gateway = aws_security_group.gateway.id, watcher = aws_security_group.watcher.id }
  security_group_id            = aws_security_group.proxy.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = each.value
}
resource "aws_vpc_security_group_egress_rule" "proxy_db" {
  security_group_id            = aws_security_group.proxy.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.db.id
}
resource "aws_vpc_security_group_ingress_rule" "db_proxy" {
  security_group_id            = aws_security_group.db.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.proxy.id
}
resource "aws_vpc_security_group_egress_rule" "bootstrap_db" {
  count                        = var.bootstrap_enabled ? 1 : 0
  security_group_id            = aws_security_group.bootstrap.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.db.id
}
resource "aws_vpc_security_group_ingress_rule" "db_bootstrap" {
  count                        = var.bootstrap_enabled ? 1 : 0
  security_group_id            = aws_security_group.db.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.bootstrap.id
}
resource "aws_vpc_security_group_egress_rule" "gateway_valkey" {
  security_group_id            = aws_security_group.gateway.id
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  referenced_security_group_id = aws_security_group.valkey.id
}
resource "aws_vpc_security_group_ingress_rule" "valkey_gateway" {
  security_group_id            = aws_security_group.valkey.id
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  referenced_security_group_id = aws_security_group.gateway.id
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

resource "aws_vpc_security_group_egress_rule" "otel_collector" {
  for_each                     = { gateway = aws_security_group.gateway.id, watcher = aws_security_group.watcher.id }
  security_group_id            = each.value
  referenced_security_group_id = data.aws_ssm_parameter.otel_collector_security_group_id.insecure_value
  ip_protocol                  = "tcp"
  from_port                    = 4318
  to_port                      = 4318
}
