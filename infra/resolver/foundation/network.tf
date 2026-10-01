resource "aws_vpc" "resolver" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "${local.name}-vpc" }
}

resource "aws_internet_gateway" "resolver" {
  vpc_id = aws_vpc.resolver.id
  tags   = { Name = "${local.name}-igw" }
}

resource "aws_subnet" "public" {
  count                   = 2
  vpc_id                  = aws_vpc.resolver.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 3, count.index)
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-public-${count.index + 1}" }
}
resource "aws_subnet" "service" {
  count                   = 2
  vpc_id                  = aws_vpc.resolver.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 3, count.index + 2)
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-service-${count.index + 1}" }
}
resource "aws_subnet" "data" {
  count                   = 2
  vpc_id                  = aws_vpc.resolver.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 3, count.index + 4)
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-data-${count.index + 1}" }
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = { Name = "${local.name}-nat" }
}
resource "aws_nat_gateway" "resolver" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  depends_on    = [aws_internet_gateway.resolver]
  tags          = { Name = "${local.name}-nat" }
}
# The gateway was first declared under the label "dev"; existing state follows the rename.
moved {
  from = aws_nat_gateway.dev
  to   = aws_nat_gateway.resolver
}
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.resolver.id
  tags   = { Name = "${local.name}-public" }
}
resource "aws_route" "public" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.resolver.id
}
resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}
resource "aws_route_table" "service" {
  vpc_id = aws_vpc.resolver.id
  tags   = { Name = "${local.name}-service" }
}
resource "aws_route" "service" {
  route_table_id         = aws_route_table.service.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.resolver.id
}
resource "aws_route_table_association" "service" {
  count          = 2
  subnet_id      = aws_subnet.service[count.index].id
  route_table_id = aws_route_table.service.id
}
resource "aws_route_table" "data" {
  vpc_id = aws_vpc.resolver.id
  tags   = { Name = "${local.name}-data" }
}
resource "aws_route_table_association" "data" {
  count          = 2
  subnet_id      = aws_subnet.data[count.index].id
  route_table_id = aws_route_table.data.id
}

resource "aws_security_group" "gateway" {
  name   = "${local.name}-gateway"
  vpc_id = aws_vpc.resolver.id
}
resource "aws_security_group" "watcher" {
  name   = "${local.name}-watcher"
  vpc_id = aws_vpc.resolver.id
}
resource "aws_security_group" "proxy" {
  name   = "${local.name}-proxy"
  vpc_id = aws_vpc.resolver.id
}
resource "aws_security_group" "db" {
  name   = "${local.name}-db"
  vpc_id = aws_vpc.resolver.id
}
resource "aws_security_group" "valkey" {
  name   = "${local.name}-valkey"
  vpc_id = aws_vpc.resolver.id
}
resource "aws_security_group" "bootstrap" {
  name   = "${local.name}-bootstrap"
  vpc_id = aws_vpc.resolver.id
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
