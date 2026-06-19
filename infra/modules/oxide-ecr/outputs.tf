output "repository_urls" {
  description = "Map of repo name → full repository URL (account.dkr.ecr.region.amazonaws.com/<name>). Use this in `docker tag` / `docker push` commands."
  value = {
    for k, r in aws_ecr_repository.this : k => r.repository_url
  }
}

output "repository_arns" {
  description = "Map of repo name → repository ARN. Use this in IAM policy statements scoping ECR actions to specific repos."
  value = {
    for k, r in aws_ecr_repository.this : k => r.arn
  }
}

output "registry_id" {
  description = "AWS account ID hosting these repositories (same for every repo this module owns)."
  value       = length(aws_ecr_repository.this) > 0 ? values(aws_ecr_repository.this)[0].registry_id : ""
}
