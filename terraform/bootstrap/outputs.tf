output "account_id" {
  value       = var.account_id
  description = "Account this bootstrap was applied against."
}

output "region" {
  value       = var.region
  description = "Region the state backend lives in."
}

output "state_bucket" {
  value       = aws_s3_bucket.tfstate.id
  description = "S3 bucket holding Terraform state."
}

output "lock_table" {
  value       = aws_dynamodb_table.tfstate_locks.name
  description = "DynamoDB lock table name."
}

output "kms_key_arn" {
  value       = aws_kms_key.tfstate.arn
  description = "ARN of the KMS key encrypting state objects."
}

output "kms_alias" {
  value       = aws_kms_alias.tfstate.name
  description = "Alias of the state KMS key."
}

output "backend_config" {
  description = "Snippet to paste into each env's backend.s3.tf after the first bootstrap apply."
  value = {
    bucket         = aws_s3_bucket.tfstate.id
    region         = var.region
    dynamodb_table = aws_dynamodb_table.tfstate_locks.name
    kms_key_id     = aws_kms_key.tfstate.arn
    encrypt        = true
  }
}
