data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "ecs_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "router_execution" {
  name               = "${local.short}-router-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_trust.json
}
resource "aws_iam_role" "router_task" {
  name               = "${local.short}-router-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_trust.json
}
resource "aws_iam_role" "registrar_execution" {
  name               = "${local.short}-registrar-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_trust.json
}
resource "aws_iam_role" "registrar_task" {
  name               = "${local.short}-registrar-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_trust.json
}

resource "aws_iam_role_policy_attachment" "router_execution" {
  role       = aws_iam_role.router_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy_attachment" "registrar_execution" {
  role       = aws_iam_role.registrar_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy_attachment" "router_registry_read" {
  role       = aws_iam_role.router_task.name
  policy_arn = data.terraform_remote_state.platform.outputs.router_registry_read_policy_arn
}
resource "aws_iam_role_policy_attachment" "registrar_registry_write" {
  role       = aws_iam_role.registrar_task.name
  policy_arn = data.terraform_remote_state.platform.outputs.registrar_registry_write_policy_arn
}

data "aws_iam_policy_document" "router" {
  statement {
    actions   = ["dynamodb:UpdateItem"]
    resources = [aws_dynamodb_table.ip_budget.arn]
  }
  statement {
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.ip_budget_mb.arn]
  }
}
resource "aws_iam_role_policy" "router" {
  name   = "router-budget"
  role   = aws_iam_role.router_task.id
  policy = data.aws_iam_policy_document.router.json
}

data "aws_iam_policy_document" "registrar_secret" {
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat(
      [for secret in values(aws_secretsmanager_secret.registrar) : secret.arn],
      [for secret in values(data.aws_secretsmanager_secret.shared) : secret.arn]
    )
  }
  statement {
    actions = ["ssm:GetParameters"]
    resources = [
      "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter${var.aztec_node_url_parameter}"
    ]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.registrar.arn, data.aws_kms_key.shared_secrets.arn]
  }
}
resource "aws_iam_role_policy" "registrar_secret" {
  name   = "funded-key-injection"
  role   = aws_iam_role.registrar_execution.id
  policy = data.aws_iam_policy_document.registrar_secret.json
}

locals {
  asg_arns = [for release in var.releases :
  "arn:aws:autoscaling:${var.aws_region}:${data.aws_caller_identity.current.account_id}:autoScalingGroup:*:autoScalingGroupName/${local.asg_names[release.id]}"]
  # An imported release has no bridge receipt and records its L2 artifact itself.
  artifact_arns = flatten([for release in var.releases : [
    for path in compact([
      release.host_release.path,
      try(release.bridge.path, null),
      try(local.bridges[release.id].l2Artifact.path, local.hosts[release.id].publicRelease.l2Artifact.path),
    ]) : "arn:aws:s3:::${var.catalog_bucket}/${path}"
  ]])
}

data "aws_iam_policy_document" "registrar" {
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem", "dynamodb:TransactWriteItems"]
    resources = [aws_dynamodb_table.claims.arn]
  }
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:TransactWriteItems"]
    resources = [aws_dynamodb_table.jobs.arn]
  }
  statement {
    actions   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
    resources = [aws_dynamodb_table.l1_lock.arn]
  }
  statement {
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
    resources = [aws_sqs_queue.lifecycle.arn]
  }
  statement {
    actions   = ["autoscaling:RecordLifecycleActionHeartbeat", "autoscaling:CompleteLifecycleAction", "autoscaling:SetInstanceHealth"]
    resources = local.asg_arns
  }
  statement {
    actions   = ["autoscaling:DescribeAutoScalingGroups", "ec2:DescribeInstances"]
    resources = ["*"]
  }
  statement {
    actions   = ["s3:GetObject"]
    resources = local.artifact_arns
  }
  dynamic "statement" {
    for_each = length(var.release_artifact_kms_key_arns) > 0 ? [1] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = tolist(var.release_artifact_kms_key_arns)
    }
  }
}
resource "aws_iam_role_policy" "registrar" {
  name   = "fleet-coordinator"
  role   = aws_iam_role.registrar_task.id
  policy = data.aws_iam_policy_document.registrar.json
}

# Read-only incident access can be attached to an operator role outside this stack.
data "aws_iam_policy_document" "operator" {
  statement {
    actions   = ["ecs:DescribeClusters", "ecs:DescribeServices", "ecs:DescribeTasks", "ecs:ListTasks"]
    resources = ["*"]
  }
  statement {
    actions   = ["logs:DescribeLogStreams", "logs:GetLogEvents", "logs:FilterLogEvents"]
    resources = ["${aws_cloudwatch_log_group.registrar.arn}:*", "${aws_cloudwatch_log_group.router.arn}:*"]
  }
  statement {
    actions = ["dynamodb:GetItem", "dynamodb:Scan"]
    resources = [aws_dynamodb_table.claims.arn, aws_dynamodb_table.jobs.arn, aws_dynamodb_table.l1_lock.arn,
    data.terraform_remote_state.platform.outputs.identity_registry_table_arn]
  }
  statement {
    actions   = ["sqs:GetQueueAttributes"]
    resources = [aws_sqs_queue.lifecycle.arn, aws_sqs_queue.dead_letter.arn]
  }
}
resource "aws_iam_policy" "operator" {
  name   = "${local.name}-fleet-operator-read"
  policy = data.aws_iam_policy_document.operator.json
}
