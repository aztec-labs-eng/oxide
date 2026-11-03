locals {
  slack_alerts                 = try(local.env.slackAlerts, null)
  slack_alerts_fields          = ["workspaceId", "channelId", "existingConfiguration", "otherTopicArns"]
  slack_existing_configuration = try(local.slack_alerts.existingConfiguration, null)
}

data "aws_iam_policy_document" "slack_alerts_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["chatbot.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "slack_alerts" {
  statement {
    sid       = "FormatAlarmNotifications"
    actions   = ["cloudwatch:Describe*", "cloudwatch:Get*", "cloudwatch:List*"]
    resources = ["*"]
  }
}

resource "aws_iam_role" "slack_alerts" {
  count              = local.slack_alerts == null ? 0 : 1
  name               = "${local.root_resource_prefix}-alerts-slack-${var.environment}"
  description        = "Amazon Q Developer reads CloudWatch with this role to format the alerts that it posts in Slack"
  assume_role_policy = data.aws_iam_policy_document.slack_alerts_assume.json
}

resource "aws_iam_role_policy" "slack_alerts" {
  count  = length(aws_iam_role.slack_alerts)
  name   = "alarm-notifications"
  role   = aws_iam_role.slack_alerts[0].id
  policy = data.aws_iam_policy_document.slack_alerts.json
}

resource "aws_chatbot_slack_channel_configuration" "alerts" {
  count    = local.slack_alerts == null ? 0 : 1
  provider = aws.chatbot

  configuration_name          = coalesce(local.slack_existing_configuration, "${local.root_resource_prefix}-alerts-${var.environment}")
  iam_role_arn                = aws_iam_role.slack_alerts[0].arn
  slack_team_id               = local.slack_alerts.workspaceId
  slack_channel_id            = local.slack_alerts.channelId
  sns_topic_arns              = concat([aws_sns_topic.alerts.arn], try(local.slack_alerts.otherTopicArns, []))
  logging_level               = "ERROR"
  user_authorization_required = true
  guardrail_policy_arns       = ["arn:aws:iam::aws:policy/CloudWatchReadOnlyAccess"]

  depends_on = [aws_iam_role_policy.slack_alerts]

  lifecycle {
    precondition {
      condition     = length(setsubtract(keys(local.slack_alerts), local.slack_alerts_fields)) == 0
      error_message = "slackAlerts accepts only these fields: ${join(", ", local.slack_alerts_fields)}."
    }
    precondition {
      condition     = can(regex("^T[A-Z0-9]+$", local.slack_alerts.workspaceId))
      error_message = "slackAlerts.workspaceId must be the Slack workspace ID that starts with T."
    }
    precondition {
      condition     = can(regex("^[CG][A-Z0-9]+$", local.slack_alerts.channelId))
      error_message = "slackAlerts.channelId must be a Slack channel ID that starts with C or G."
    }
    precondition {
      condition     = alltrue([for arn in try(local.slack_alerts.otherTopicArns, []) : can(regex("^arn:aws:sns:[a-z0-9-]+:${local.expected_account_id}:[A-Za-z0-9_-]+$", arn))])
      error_message = "slackAlerts.otherTopicArns must hold SNS topic ARNs in the environment's account."
    }
  }
}

import {
  for_each = local.slack_existing_configuration == null ? toset([]) : toset([local.slack_existing_configuration])
  to       = aws_chatbot_slack_channel_configuration.alerts[0]
  id       = "arn:aws:chatbot::${local.expected_account_id}:chat-configuration/slack-channel/${each.value}"
}
