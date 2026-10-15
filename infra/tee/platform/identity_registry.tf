resource "aws_dynamodb_table" "identity_registry" {
  name                        = "${local.name}-identity-registry"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "TeeAddress"
  deletion_protection_enabled = true

  attribute {
    name = "TeeAddress"
    type = "S"
  }

  ttl {
    attribute_name = "ExpiresAt"
    enabled        = true
  }

  point_in_time_recovery { enabled = true }
  server_side_encryption { enabled = true }
  tags = { Name = "${local.name}-identity-registry" }
}

# These policies are attached when the router and registrar runtime roles are provisioned.
# Parent hosts receive neither policy.
data "aws_iam_policy_document" "router_registry_read" {
  statement {
    actions   = ["dynamodb:Scan"]
    resources = [aws_dynamodb_table.identity_registry.arn]
  }
}

resource "aws_iam_policy" "router_registry_read" {
  name   = "${local.name}-router-registry-read"
  policy = data.aws_iam_policy_document.router_registry_read.json
}

data "aws_iam_policy_document" "registrar_registry_write" {
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:TransactWriteItems"]
    resources = [aws_dynamodb_table.identity_registry.arn]
  }
}

resource "aws_iam_policy" "registrar_registry_write" {
  name   = "${local.name}-registrar-registry-write"
  policy = data.aws_iam_policy_document.registrar_registry_write.json
}
