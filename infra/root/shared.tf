resource "aws_ecr_repository" "tee_service" {
  for_each             = toset(["registrar", "router"])
  name                 = "${local.root_resource_prefix}-tee-${each.key}-${var.environment}"
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_repository" "shared_service" {
  for_each             = toset(["relayer", "resolver", "snapshot"])
  name                 = "oxide-${each.key}-${var.environment}"
  image_tag_mutability = "IMMUTABLE"

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# BuildKit writes and replaces these tags on each build. Runtime repositories
# stay immutable and contain only images that have passed publication checks.
resource "aws_ecr_repository" "build_cache" {
  name                 = "oxide-build-cache-${var.environment}"
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "build_cache" {
  repository = aws_ecr_repository.build_cache.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Expire replaced BuildKit cache manifests after seven days"
      selection = {
        tagStatus   = "untagged"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 7
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_sns_topic" "alerts" {
  name = "${local.root_resource_prefix}-${var.environment}-alerts"
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts_topic.json
}

data "aws_iam_policy_document" "alerts_topic" {
  statement {
    sid       = "CloudWatchAlarmsPublish"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:cloudwatch:${local.aws_region}:${data.aws_caller_identity.current.account_id}:alarm:*"]
    }
  }
}

# OnCall confirms the subscription itself and reads the SNS envelope, so raw delivery stays off.
resource "aws_sns_topic_subscription" "alerts_oncall" {
  count                  = nonsensitive(var.alerts_oncall_sns_url == "") ? 0 : 1
  topic_arn              = aws_sns_topic.alerts.arn
  protocol               = "https"
  endpoint               = var.alerts_oncall_sns_url
  endpoint_auto_confirms = true
  raw_message_delivery   = false
}
