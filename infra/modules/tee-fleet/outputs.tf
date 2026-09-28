output "eif_bucket_id" {
  description = "EIF artifacts bucket name."
  value       = module.eif_bucket.id
}

output "eif_bucket_arn" {
  description = "EIF artifacts bucket ARN."
  value       = module.eif_bucket.arn
}

output "public_eifs_distribution_arns" {
  description = "ARN of the public EIF distribution, or an empty list when public EIFs are off. The caller grants these kms:Decrypt on the app key."
  value       = aws_cloudfront_distribution.public_eifs[*].arn
}

output "public_eifs_base_url" {
  description = "HTTPS URL of the public EIF list, or null when public EIFs are off. An EIF is at <url>/<eifSha256>/oxide-tee.eif, next to its measurements.json."
  value       = var.public_eifs_enabled ? "https://${var.public_eifs_dns == null ? aws_cloudfront_distribution.public_eifs[0].domain_name : var.public_eifs_dns.domain_name}${local.public_eifs_path}" : null
}

output "ecs_cluster_name" {
  description = "ECS cluster the per-version router services run on."
  value       = aws_ecs_cluster.fleet.name
}

output "ecs_cluster_arn" {
  description = "ECS cluster ARN."
  value       = aws_ecs_cluster.fleet.arn
}

output "cloudmap_namespace_id" {
  description = "Cloud Map HTTP namespace id. Per-version deploys create their `tee-<version>` service inside it."
  value       = aws_service_discovery_http_namespace.fleet.id
}

output "cloudmap_namespace_name" {
  description = "Cloud Map HTTP namespace name (the router's DiscoverInstances scope)."
  value       = aws_service_discovery_http_namespace.fleet.name
}

output "alb_security_group_id" {
  description = "Security group the per-version fleet ALBs attach."
  value       = aws_security_group.alb.id
}

output "router_security_group_id" {
  description = "Security group the per-version router tasks attach."
  value       = aws_security_group.router.id
}

output "router_task_role_arn" {
  description = "Router ECS task role ARN. The deploy passes it in each version's task definition."
  value       = aws_iam_role.router_task.arn
}

output "router_execution_role_arn" {
  description = "Router ECS execution role ARN (ECR pull + awslogs)."
  value       = aws_iam_role.router_execution.arn
}

output "registrar_role_arn" {
  description = "Registrar Lambda role ARN. The deploy passes it at CreateFunction time."
  value       = aws_iam_role.registrar.arn
}

output "subnet_ids" {
  description = "Public (default-VPC) subnet ids the per-version ALB and router tasks spread across."
  value       = data.aws_subnets.public.ids
}

output "private_subnet_ids" {
  description = "Private subnet ids the fleet ASG and the registrar Lambda live in. No public IPs; egress via the NAT gateway."
  value       = [for s in aws_subnet.private : s.id]
}

output "host_security_group_id" {
  description = "Security group for fleet hosts. Ingress only from the router and the registrar; the per-version launch template attaches it."
  value       = aws_security_group.host.id
}

output "registrar_security_group_id" {
  description = "Security group for the registrar Lambda's ENIs. The deploy passes it in the function's VpcConfig."
  value       = aws_security_group.registrar.id
}

output "nat_gateway_id" {
  description = "The fleet's single NAT gateway."
  value       = aws_nat_gateway.fleet.id
}

output "nat_public_ip" {
  description = "Elastic IP the private tier egresses from. Allow-list this on any L1 RPC / node provider that filters by source."
  value       = aws_eip.nat.public_ip
}

output "alarms_topic_arn" {
  description = "SNS topic the fleet alarms (env-level funding + per-version deploy-created) publish to."
  value       = aws_sns_topic.fleet_alarms.arn
}

output "host_ami_id" {
  description = "Baked fleet host AMI (toolchain pre-installed). Per-version launch templates launch hosts from it."
  value       = one(aws_imagebuilder_image.host.output_resources[0].amis[*].image)
}

output "registrar_key_secret_name" {
  description = "Secrets Manager name of the registrar L1 key slot."
  value       = module.registrar_key.name
}

output "web_acl_arn" {
  description = "Regional WAF Web ACL ARN. The per-version deploy associates it with the ALB it creates."
  value       = aws_wafv2_web_acl.tee_fleet.arn
}

output "private_route_table_id" {
  description = "Route table of the fleet's private tier; the bootstrap adds the resolver-VPC peering return route so the collector can answer peered producers."
  value       = aws_route_table.private.id
}
