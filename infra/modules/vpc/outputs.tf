output "vpc_id" {
  description = "VPC ID."
  value       = aws_vpc.this.id
}

output "cidr_block" {
  description = "VPC CIDR."
  value       = aws_vpc.this.cidr_block
}

output "public_subnet_ids" {
  description = "Public subnet IDs. The NAT gateway and the service host both live in the first."
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "Private subnet IDs. RDS, RDS Proxy, ElastiCache, and the gateway's Lambda ENIs live here."
  value       = aws_subnet.private[*].id
}

output "private_route_table_id" {
  description = "Private route table."
  value       = aws_route_table.private.id
}

output "public_route_table_id" {
  description = "Public route table."
  value       = aws_route_table.public.id
}

output "nat_public_ip" {
  description = "NAT gateway's public IP — the source address of every outbound call from the private subnets."
  value       = aws_eip.nat.public_ip
}
