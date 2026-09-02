# ---------- Proof-job queue ----------
#
# Substrate for the interim proof cache: the gateway and the watcher post one job per user, and the prover Lambda
# consumes them. The prover function itself is NOT created here — like the gateway function it needs an image that
# does not exist at bootstrap time, so `deploy/resolver-gateway-stage.sh` creates it and its event source mapping.
#
# Standard, not FIFO: the prover claims each cache slot before it proves, so a duplicate delivery costs one store
# round trip instead of a second proof.

resource "aws_sqs_queue" "proof_jobs_dlq" {
  # checkov:skip=CKV_AWS_27:Jobs carry a user address that is public on-chain — no key material or user data — so the default AWS-managed key is sufficient.
  name = "${local.function_name}-proof-jobs-dlq"

  message_retention_seconds = var.proof_job_dlq_retention_seconds
  tags                      = var.tags
}

resource "aws_sqs_queue" "proof_jobs" {
  # checkov:skip=CKV_AWS_27:Jobs carry a user address that is public on-chain — no key material or user data — so the default AWS-managed key is sufficient.
  name = "${local.function_name}-proof-jobs"

  # Six times the prover's function timeout, per AWS guidance: a delivery stays invisible until the invocation that
  # holds it can no longer be running, so a slow proof is never handed to a second prover.
  visibility_timeout_seconds = var.proof_job_visibility_timeout_seconds

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.proof_jobs_dlq.arn
    # A job that fails three receives is not a transient RPC blip; it belongs in the DLQ where the alarm sees it.
    maxReceiveCount = 3
  })

  tags = var.tags
}

# ---------- Alarms ----------

# A prover that cannot keep up (or is not running at all) shows as age, not as depth: the queue drains at whatever
# rate the concurrency cap allows, so depth alone is a load signal while age is a liveness signal.
resource "aws_cloudwatch_metric_alarm" "proof_jobs_stalled" {
  alarm_name        = "${local.function_name}-proof-jobs-stalled"
  alarm_description = "Proof jobs are waiting more than 15 minutes. The prover is down, throttled, or failing every job; resolves keep working but every one of them proves inline."

  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = aws_sqs_queue.proof_jobs.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.proof_job_age_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  # An empty queue publishes no age datapoint, and no backlog is the healthy state.
  treat_missing_data = "notBreaching"

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}

# Anything in the DLQ was retried three times and still failed: a bad registry read, a store outage, or a bug.
resource "aws_cloudwatch_metric_alarm" "proof_jobs_dead_lettered" {
  alarm_name        = "${local.function_name}-proof-jobs-dead-lettered"
  alarm_description = "Proof jobs exhausted their retries and landed in the dead-letter queue. The cache stops being refilled for those users and their resolves prove inline."

  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.proof_jobs_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  alarm_actions = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]
  ok_actions    = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  tags = var.tags
}
