terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

# A small two-AZ VPC for the resolver's managed data stores and the gateway's Lambda ENIs. Public subnets carry the NAT
# gateway; the private subnets hold RDS, RDS Proxy, ElastiCache, and the gateway ENIs, which reach Secrets Manager and
# the L1 RPC through NAT.
#
# One NAT gateway (not one per AZ) is a deliberate cost/availability trade: an AZ outage taking the NAT with it stops
# resolves, which is already a capped-availability service.

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)
  # /16 split into /20s: 0,1 public; 2,3 private.
  public_cidrs  = [cidrsubnet(var.cidr_block, 4, 0), cidrsubnet(var.cidr_block, 4, 1)]
  private_cidrs = [cidrsubnet(var.cidr_block, 4, 2), cidrsubnet(var.cidr_block, 4, 3)]
}

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "this" {
  # checkov:skip=CKV2_AWS_11:VPC flow logs need a dedicated log destination + retention budget; deferred with the rest of this bootstrap's logging posture.
  # checkov:skip=CKV2_AWS_12:The default SG is left untouched by this module; nothing is ever attached to it (every resource here gets its own SG).
  cidr_block           = var.cidr_block
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags = merge(var.tags, {
    Name = "oxide-${var.name}"
  })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}"
  })
}

resource "aws_subnet" "public" {
  count             = length(local.azs)
  vpc_id            = aws_vpc.this.id
  cidr_block        = local.public_cidrs[count.index]
  availability_zone = local.azs[count.index]
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-public-${local.azs[count.index]}"
  })
}

resource "aws_subnet" "private" {
  count             = length(local.azs)
  vpc_id            = aws_vpc.this.id
  cidr_block        = local.private_cidrs[count.index]
  availability_zone = local.azs[count.index]
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-private-${local.azs[count.index]}"
  })
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-nat"
  })
}

resource "aws_nat_gateway" "this" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}"
  })
  depends_on = [aws_internet_gateway.this]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-public"
  })
}

resource "aws_route" "public_default" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  count          = length(aws_subnet.public)
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.this.id
  tags = merge(var.tags, {
    Name = "oxide-${var.name}-private"
  })
}

resource "aws_route" "private_default" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.this.id
}

resource "aws_route_table_association" "private" {
  count          = length(aws_subnet.private)
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}
