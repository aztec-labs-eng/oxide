variable "env_name" {
  description = "Environment name (dev/staging/prod)."
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,30}$", var.env_name))
    error_message = "env_name must be a short lowercase slug."
  }
}

variable "account_id" {
  description = "AWS account id, used in constructed ARNs."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "ssm_prefix" {
  description = "SSM path prefix of the env, for example /oxide/dev. The global OTLP token parameter is <ssm_prefix>/secrets/global-otel-api-key."
  type        = string
}

variable "region" {
  description = "Region, used in constructed ARNs, the awslogs driver, and the awsemf exporter."
  type        = string
}

variable "vpc_id" {
  description = "VPC the collector task, its security group, and the private DNS namespace attach to."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnet ids the collector task runs in. Egress (image pull, CloudWatch Logs API) goes through the subnets' NAT gateway."
  type        = list(string)
  validation {
    condition     = length(var.subnet_ids) > 0
    error_message = "at least one subnet is required."
  }
}

variable "producer_security_group_ids" {
  description = "Security groups allowed to send OTLP/HTTP to the collector, keyed by a short producer name used in the rule description."
  type        = map(string)
}

variable "client_cidrs" {
  description = "CIDRs in the collector's VPC allowed to send OTLP/HTTP, keyed by a short name used in the rule description."
  type        = map(string)
  default     = {}
}

variable "peer_vpcs" {
  description = "Peered VPCs whose services also send OTLP/HTTP, keyed by a short name. Each peer gets an ingress rule for its CIDR and an association of the namespace's private hosted zone, so its services can resolve the collector name. The peering connection and routes must already exist."
  type = map(object({
    vpc_id     = string
    cidr_block = string
  }))
  default = {}
}

variable "collector_image" {
  description = "OpenTelemetry Collector Contrib image reference. Upstream image pinned by digest: the tag alone is mutable, and the digest freezes the exact reviewed bytes."
  type        = string
  default     = "otel/opentelemetry-collector-contrib:0.156.0@sha256:125bdbeb7590cc1952c5b3430ecf14063568980c2c93d5b38676cc0446ed8108"
}

variable "otlp_port" {
  description = "OTLP/HTTP port the collector listens on."
  type        = number
  default     = 4318
}

variable "desired_count" {
  description = "Collector task count. One everywhere initially; raise deliberately when availability requirements justify it."
  type        = number
  default     = 1
}

variable "alarm_sns_topic_arn" {
  description = "SNS topic the missing-heartbeat alarm publishes to."
  type        = string
}

variable "heartbeat_missing_minutes" {
  description = "Consecutive one-minute periods without a collector heartbeat that make the alarm active."
  type        = number
}

variable "tags" {
  description = "Additional tags. Merged with provider-level default_tags."
  type        = map(string)
  default     = {}
}

variable "global_otel_endpoint" {
  description = "OTLP/HTTP base URL of the global Aztec collector. Null disables global forwarding."
  type        = string
  default     = null

  validation {
    condition     = var.global_otel_endpoint == null || var.global_otel_endpoint == "https://otel.aztec-labs.com"
    error_message = "global_otel_endpoint must be https://otel.aztec-labs.com or null."
  }
}

variable "aws_metrics_image" {
  description = "YACE (yet-another-cloudwatch-exporter) image reference for the AWS metrics exporter. It runs only when global forwarding is on. Upstream image pinned by digest: the tag alone is mutable, and the digest freezes the exact reviewed bytes."
  type        = string
  default     = "quay.io/prometheuscommunity/yet-another-cloudwatch-exporter:v0.68.0@sha256:651b4041d9c3289f7766fac755127fe610ed7857c6dec687dc66015b7ac987be"
}

variable "aws_metrics_interval_seconds" {
  description = "CloudWatch statistic period of the AWS metrics exporter, and the interval at which it polls CloudWatch. GetMetricData bills each polled metric statistic, so a shorter interval costs proportionally more."
  type        = number
  default     = 300

  validation {
    condition     = var.aws_metrics_interval_seconds >= 60 && var.aws_metrics_interval_seconds % 60 == 0
    error_message = "aws_metrics_interval_seconds must be a multiple of 60, at least 60."
  }
}

variable "aws_metrics_jobs" {
  description = "AWS-native CloudWatch metrics the exporter sends to the global collector, keyed by CloudWatch namespace. Each namespace must be one that YACE discovers by tag. dimensions is the exact CloudWatch dimension set to read: it must identify one resource, because YACE does not scope a metric that matches no discovered resource (for example an account-wide aggregate) to the env. statistics are CloudWatch statistics (Sum, Average, Minimum, Maximum, SampleCount, pNN). nil_to_zero exports 0 instead of NaN for a period without data, for counts."
  type = map(object({
    dimensions = list(string)
    metrics = list(object({
      name        = string
      statistics  = list(string)
      nil_to_zero = optional(bool, false)
    }))
  }))
  default = {
    "AWS/Lambda" = {
      dimensions = ["FunctionName"]
      metrics = [
        { name = "Invocations", statistics = ["Sum"], nil_to_zero = true },
        { name = "Errors", statistics = ["Sum"], nil_to_zero = true },
        { name = "Throttles", statistics = ["Sum"], nil_to_zero = true },
        { name = "Duration", statistics = ["Average", "p95"] },
      ]
    }
    "ECS/ContainerInsights" = {
      dimensions = ["ClusterName", "ServiceName"]
      metrics = [
        { name = "CpuUtilized", statistics = ["Average"] },
        { name = "MemoryUtilized", statistics = ["Average"] },
        { name = "RunningTaskCount", statistics = ["Minimum"] },
        { name = "DesiredTaskCount", statistics = ["Maximum"] },
      ]
    }
    "AWS/EC2" = {
      dimensions = ["InstanceId"]
      metrics = [
        { name = "CPUUtilization", statistics = ["Average"] },
        { name = "StatusCheckFailed", statistics = ["Maximum"] },
      ]
    }
    "AWS/AutoScaling" = {
      dimensions = ["AutoScalingGroupName"]
      metrics = [
        { name = "GroupInServiceInstances", statistics = ["Minimum"] },
        { name = "GroupDesiredCapacity", statistics = ["Maximum"] },
      ]
    }
    "AWS/SQS" = {
      dimensions = ["QueueName"]
      metrics = [
        { name = "ApproximateNumberOfMessagesVisible", statistics = ["Maximum"] },
        { name = "ApproximateAgeOfOldestMessage", statistics = ["Maximum"] },
      ]
    }
    "AWS/RDS" = {
      dimensions = ["DBInstanceIdentifier"]
      metrics = [
        { name = "CPUUtilization", statistics = ["Average"] },
        { name = "DatabaseConnections", statistics = ["Maximum"] },
        { name = "FreeStorageSpace", statistics = ["Minimum"] },
        { name = "FreeableMemory", statistics = ["Minimum"] },
      ]
    }
    "AWS/ElastiCache" = {
      dimensions = ["CacheClusterId"]
      metrics = [
        { name = "EngineCPUUtilization", statistics = ["Maximum"] },
        { name = "Evictions", statistics = ["Sum"], nil_to_zero = true },
        { name = "CurrConnections", statistics = ["Maximum"] },
      ]
    }
    "AWS/ApiGateway" = {
      dimensions = ["ApiId", "Stage"]
      metrics = [
        { name = "Count", statistics = ["Sum"], nil_to_zero = true },
        { name = "4xx", statistics = ["Sum"], nil_to_zero = true },
        { name = "5xx", statistics = ["Sum"], nil_to_zero = true },
        { name = "Latency", statistics = ["Average", "p95"] },
      ]
    }
  }

  validation {
    condition     = alltrue([for job in values(var.aws_metrics_jobs) : length(job.dimensions) > 0 && length(job.metrics) > 0])
    error_message = "every aws_metrics_jobs entry needs a non-empty dimensions list and at least one metric."
  }
}
