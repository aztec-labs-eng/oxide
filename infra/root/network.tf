locals {
  network_config   = local.network_configs[var.environment]
  network_id       = "zkmoney-${var.environment}-${local.aws_region}"
  azs              = local.network_config.availability_zones
  shared_cidr      = cidrsubnet(local.network_config.vpc_cidr, 4, 0)
  environment_cidr = cidrsubnet(local.network_config.vpc_cidr, 4, 1)
  tiers            = ["public", "service", "data", "host"]
  subnets = {
    for item in flatten([
      for tier_index, tier in local.tiers : [
        for az_index, az in local.azs : {
          key  = "${tier}-${az_index}"
          tier = tier
          az   = az
          cidr = cidrsubnet(local.environment_cidr, 4, tier_index * 2 + az_index)
        }
      ]
    ]) : item.key => item
  }
  endpoint_sources = { for key, subnet in local.subnets : key => subnet if contains(["service", "host"], subnet.tier) }
}

resource "terraform_data" "network_guard" {
  input = local.network_id
  lifecycle {
    precondition {
      condition = (
        try(tonumber(split("/", local.network_config.vpc_cidr)[1]), 0) == 16 &&
        length(local.azs) == 2 && length(distinct(local.azs)) == 2 && alltrue([
          for az in local.azs : startswith(az, "${local.aws_region}")
        ])
      )
      error_message = "The environment network needs a /16 VPC CIDR and two distinct AZs in its Region."
    }
  }
}

resource "aws_vpc" "shared" {
  cidr_block           = local.network_config.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "oxide-${local.network_id}" }
}

resource "aws_internet_gateway" "shared" {
  vpc_id = aws_vpc.shared.id
  tags   = { Name = "oxide-${local.network_id}" }
}

resource "aws_subnet" "environment" {
  for_each                = local.subnets
  vpc_id                  = aws_vpc.shared.id
  availability_zone       = each.value.az
  cidr_block              = each.value.cidr
  map_public_ip_on_launch = false
  tags = {
    Name        = "oxide-${var.environment}-${each.key}"
    Environment = var.environment
    Tier        = each.value.tier
  }
}

# The NAT and interface endpoints belong to the network, not to a deployment unit.
resource "aws_subnet" "egress" {
  vpc_id                  = aws_vpc.shared.id
  availability_zone       = local.azs[0]
  cidr_block              = cidrsubnet(local.shared_cidr, 4, 0)
  map_public_ip_on_launch = false
  tags                    = { Name = "oxide-${local.network_id}-egress" }
}

resource "aws_subnet" "endpoint" {
  count                   = 2
  vpc_id                  = aws_vpc.shared.id
  availability_zone       = local.azs[count.index]
  cidr_block              = cidrsubnet(local.shared_cidr, 4, count.index + 1)
  map_public_ip_on_launch = false
  tags                    = { Name = "oxide-${local.network_id}-endpoint-${count.index + 1}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.shared.id
  tags   = { Name = "oxide-${local.network_id}-public" }
}

resource "aws_route" "public" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.shared.id
}

resource "aws_route_table_association" "egress" {
  subnet_id      = aws_subnet.egress.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "public" {
  for_each       = { for key, subnet in local.subnets : key => subnet if subnet.tier == "public" }
  subnet_id      = aws_subnet.environment[each.key].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = { Name = "oxide-${local.network_id}-nat" }
}

resource "aws_nat_gateway" "shared" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.egress.id
  depends_on    = [aws_internet_gateway.shared]
  tags          = { Name = "oxide-${local.network_id}-nat" }
}

resource "aws_route_table" "service" {
  vpc_id = aws_vpc.shared.id
  tags   = { Name = "oxide-${var.environment}-service" }
}

resource "aws_route" "service" {
  route_table_id         = aws_route_table.service.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.shared.id
}

resource "aws_route_table" "data" {
  vpc_id = aws_vpc.shared.id
  tags   = { Name = "oxide-${var.environment}-data" }
}

resource "aws_route_table" "host" {
  vpc_id = aws_vpc.shared.id
  tags   = { Name = "oxide-${var.environment}-host" }
}

resource "aws_route_table" "endpoint" {
  vpc_id = aws_vpc.shared.id
  tags   = { Name = "oxide-${local.network_id}-endpoint" }
}

resource "aws_route_table_association" "private" {
  for_each  = { for key, subnet in local.subnets : key => subnet if subnet.tier != "public" }
  subnet_id = aws_subnet.environment[each.key].id
  route_table_id = (
    each.value.tier == "service" ? aws_route_table.service.id :
    each.value.tier == "data" ? aws_route_table.data.id :
    aws_route_table.host.id
  )
}

resource "aws_route_table_association" "endpoint" {
  count          = 2
  subnet_id      = aws_subnet.endpoint[count.index].id
  route_table_id = aws_route_table.endpoint.id
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.shared.id
  service_name      = "com.amazonaws.${local.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.service.id, aws_route_table.host.id]
  tags              = { Name = "oxide-${local.network_id}-s3" }
}

resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id            = aws_vpc.shared.id
  service_name      = "com.amazonaws.${local.aws_region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.service.id]
  tags              = { Name = "oxide-${local.network_id}-dynamodb" }
}

resource "aws_security_group" "endpoint" {
  name_prefix = "oxide-${local.network_id}-endpoint-"
  vpc_id      = aws_vpc.shared.id
  tags        = { Name = "oxide-${local.network_id}-endpoint" }
}

resource "aws_vpc_security_group_ingress_rule" "endpoint_clients" {
  for_each          = local.endpoint_sources
  security_group_id = aws_security_group.endpoint.id
  cidr_ipv4         = each.value.cidr
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "${var.environment} ${each.value.tier} HTTPS clients"
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = toset(["ssm", "ssmmessages", "ec2messages", "logs", "autoscaling", "ec2", "sqs", "secretsmanager", "ecr.api", "ecr.dkr"])
  vpc_id              = aws_vpc.shared.id
  service_name        = "com.amazonaws.${local.aws_region}.${each.value}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.endpoint[*].id
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = true
  tags                = { Name = "oxide-${local.network_id}-${replace(each.value, ".", "-")}" }
}

locals {
  network = {
    environment                = var.environment
    account_id                 = data.aws_caller_identity.current.account_id
    region                     = local.aws_region
    network_id                 = local.network_id
    vpc_id                     = aws_vpc.shared.id
    public_subnet_ids          = [for index in range(2) : aws_subnet.environment["public-${index}"].id]
    service_subnet_ids         = [for index in range(2) : aws_subnet.environment["service-${index}"].id]
    data_subnet_ids            = [for index in range(2) : aws_subnet.environment["data-${index}"].id]
    host_subnet_ids            = [for index in range(2) : aws_subnet.environment["host-${index}"].id]
    endpoint_security_group_id = aws_security_group.endpoint.id
  }
}

resource "aws_ssm_parameter" "environment" {
  name  = "${local.ssm_prefix}/shared/network"
  type  = "String"
  value = jsonencode(local.network)
  tags  = { Environment = var.environment }
  depends_on = [
    aws_route.service,
    aws_route.public,
    aws_route_table_association.egress,
    aws_route_table_association.private,
    aws_route_table_association.public,
    aws_vpc_endpoint.s3,
    aws_vpc_endpoint.dynamodb,
    aws_vpc_endpoint.interface,
  ]
}
