data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_prefix_list" "s3" {
  name = "com.amazonaws.${var.aws_region}.s3"
}

data "aws_prefix_list" "dynamodb" {
  name = "com.amazonaws.${var.aws_region}.dynamodb"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)
}

resource "aws_vpc" "tee" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true
  tags                 = { Name = local.name }
}

resource "aws_internet_gateway" "public" {
  vpc_id = aws_vpc.tee.id
  tags   = { Name = "${local.name}-public" }
}

resource "aws_subnet" "public" {
  count                   = 2
  vpc_id                  = aws_vpc.tee.id
  cidr_block              = var.public_subnet_cidrs[count.index]
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-public-${count.index + 1}" }
}

resource "aws_subnet" "service" {
  count                   = 2
  vpc_id                  = aws_vpc.tee.id
  cidr_block              = var.service_subnet_cidrs[count.index]
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-service-${count.index + 1}" }
}

resource "aws_subnet" "host" {
  count                   = 2
  vpc_id                  = aws_vpc.tee.id
  cidr_block              = var.host_subnet_cidrs[count.index]
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false
  tags                    = { Name = "${local.name}-host-${count.index + 1}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.tee.id
  tags   = { Name = "${local.name}-public" }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.public.id
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# Service subnets can reach the external L1/L2 RPC endpoints over HTTPS.
# Host subnets have no default route and can reach AWS services only via endpoints.
resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = { Name = "${local.name}-nat" }
}

resource "aws_nat_gateway" "service" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  depends_on    = [aws_internet_gateway.public]
  tags          = { Name = "${local.name}-service" }
}

resource "aws_route_table" "service" {
  vpc_id = aws_vpc.tee.id
  tags   = { Name = "${local.name}-service" }
}

resource "aws_route" "service_egress" {
  route_table_id         = aws_route_table.service.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.service.id
}

resource "aws_route_table_association" "service" {
  count          = 2
  subnet_id      = aws_subnet.service[count.index].id
  route_table_id = aws_route_table.service.id
}

resource "aws_route_table" "host" {
  vpc_id = aws_vpc.tee.id
  tags   = { Name = "${local.name}-host" }
}

resource "aws_route_table_association" "host" {
  count          = 2
  subnet_id      = aws_subnet.host[count.index].id
  route_table_id = aws_route_table.host.id
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.tee.id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.host.id, aws_route_table.service.id]
  tags              = { Name = "${local.name}-s3" }
}

resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id            = aws_vpc.tee.id
  service_name      = "com.amazonaws.${var.aws_region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.service.id]
  tags              = { Name = "${local.name}-dynamodb" }
}

resource "aws_security_group" "endpoint" {
  name_prefix = "${local.name}-endpoint-"
  vpc_id      = aws_vpc.tee.id
  tags        = { Name = "${local.name}-endpoint" }
}

resource "aws_vpc_security_group_ingress_rule" "endpoint_from_host" {
  security_group_id            = aws_security_group.endpoint.id
  referenced_security_group_id = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_security_group_ingress_rule" "endpoint_from_service" {
  for_each                     = { router = aws_security_group.router.id, registrar = aws_security_group.registrar.id }
  security_group_id            = aws_security_group.endpoint.id
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = toset(["ssm", "ssmmessages", "ec2messages", "logs", "autoscaling", "ec2", "sqs", "secretsmanager", "ecr.api", "ecr.dkr"])
  vpc_id              = aws_vpc.tee.id
  service_name        = "com.amazonaws.${var.aws_region}.${each.value}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.host[*].id
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = true
  tags                = { Name = "${local.name}-${replace(each.value, ".", "-")}" }
}
