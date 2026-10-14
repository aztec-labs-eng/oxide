mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::111111111111:role/mock-collector"
    }
  }
}

variables {
  env_name                    = "dev"
  account_id                  = "111111111111"
  ssm_prefix                  = "/oxide/dev"
  region                      = "us-east-1"
  vpc_id                      = "vpc-0123456789abcdef0"
  subnet_ids                  = ["subnet-0123456789abcdef0"]
  producer_security_group_ids = {}
  alarm_sns_topic_arn         = "arn:aws:sns:us-east-1:111111111111:alarms"
  heartbeat_missing_minutes   = 5
  global_otel_endpoint        = "https://otel.aztec-labs.com"
}

run "copy_metrics_with_runtime_token" {
  command = plan

  assert {
    condition     = yamldecode(local.collector_config).service.pipelines["metrics/app"].exporters == ["awsemf/app"] && yamldecode(local.collector_config).service.pipelines["metrics/global"].exporters == ["otlphttp/global"]
    error_message = "Application metrics must go to both CloudWatch and global OTLP through separate pipelines."
  }

  assert {
    condition     = !contains(yamldecode(local.collector_config).service.pipelines["metrics/global"].processors, "transform/units") && contains(yamldecode(local.collector_config).service.pipelines["metrics/app"].processors, "transform/units")
    error_message = "CloudWatch unit conversion must not change the global metric copy."
  }

  assert {
    condition     = contains(yamldecode(local.collector_config).service.pipelines["metrics/global"].processors, "deltatocumulative/global") && !contains(yamldecode(local.collector_config).service.pipelines["metrics/app"].processors, "deltatocumulative/global")
    error_message = "Only the global copy must be converted to cumulative temporality; CloudWatch EMF needs delta."
  }

  assert {
    condition     = yamldecode(local.collector_config).exporters["otlphttp/global"].headers.Authorization == "Bearer $${env:GLOBAL_OTEL_API_KEY}"
    error_message = "The rendered configuration must reference the runtime token, not its value."
  }

  assert {
    condition     = yamldecode(local.collector_config).exporters["otlphttp/global"].endpoint == "https://otel.aztec-labs.com"
    error_message = "The global exporter must target the configured endpoint."
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.collector.container_definitions)[0].secrets[0].valueFrom == "arn:aws:ssm:us-east-1:111111111111:parameter/oxide/dev/secrets/global-otel-api-key"
    error_message = "ECS must obtain the token from the environment's exact SSM parameter."
  }

  assert {
    condition = alltrue([
      for env in jsondecode(aws_ecs_task_definition.collector.container_definitions)[0].environment : env.name != "GLOBAL_OTEL_API_KEY"
    ])
    error_message = "The token must not be stored as a plain task-definition environment value."
  }

  assert {
    condition = one([
      for statement in data.aws_iam_policy_document.execution.statement : statement
      if statement.sid == "ReadGlobalOtelApiKey"
    ]).resources == toset([local.global_otel_api_key_parameter_arn])
    error_message = "SSM read permission must be scoped to the token parameter."
  }

  assert {
    condition = length([
      for statement in data.aws_iam_policy_document.execution.statement : statement
      if statement.sid == "DecryptGlobalOtelApiKey"
    ]) == 0
    error_message = "The default AWS-managed SSM key must not add a custom KMS grant."
  }
}

run "global_forwarding_disabled" {
  command = plan

  variables {
    global_otel_endpoint = null
  }

  assert {
    condition     = !contains(keys(yamldecode(local.collector_config).service.pipelines), "metrics/global") && !contains(keys(yamldecode(local.collector_config).exporters), "otlphttp/global")
    error_message = "A null endpoint must render no global pipeline or exporter."
  }


  assert {
    condition     = !strcontains(local.collector_config, "GLOBAL_OTEL_API_KEY")
    error_message = "A null endpoint must render no reference to the token."
  }

  assert {
    condition     = yamldecode(local.collector_config).service.pipelines["metrics/app"].exporters == ["awsemf/app"]
    error_message = "The CloudWatch pipeline must stay in place when global forwarding is off."
  }

  assert {
    condition     = length(jsondecode(aws_ecs_task_definition.collector.container_definitions)[0].secrets) == 0
    error_message = "A null endpoint must add no ECS secret, so a missing parameter cannot stop the task."
  }

  assert {
    condition = length([
      for statement in data.aws_iam_policy_document.execution.statement : statement
      if statement.sid == "ReadGlobalOtelApiKey"
    ]) == 0
    error_message = "A null endpoint must grant no SSM access."
  }
}

run "plaintext_endpoint" {
  command = plan
  variables {
    global_otel_endpoint = "http://otel.aztec-labs.com"
  }
  expect_failures = [var.global_otel_endpoint]
}

run "untrusted_endpoint" {
  command = plan
  variables {
    global_otel_endpoint = "https://example.com"
  }
  expect_failures = [var.global_otel_endpoint]
}

run "endpoint_with_userinfo" {
  command = plan
  variables {
    global_otel_endpoint = "https://otel.aztec-labs.com@example.com"
  }
  expect_failures = [var.global_otel_endpoint]
}

run "endpoint_with_path" {
  command = plan
  variables {
    global_otel_endpoint = "https://otel.aztec-labs.com/v1/metrics"
  }
  expect_failures = [var.global_otel_endpoint]
}
