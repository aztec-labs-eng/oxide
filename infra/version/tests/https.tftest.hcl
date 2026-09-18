# The HTTPS gate: the three account handles are one capability. A partial set and a missing set
# where the deployment env requires HTTPS both stop the plan; a complete set or an allowed plaintext
# fleet plan. Runs offline against a mocked provider: `terraform test` in this directory.

mock_provider "aws" {}

# The mock returns random strings for computed attributes; the provider validates these as ARNs.
override_data {
  target = data.aws_ssm_parameter.tee_host_ami
  values = { insecure_value = "ami-0123456789abcdef0" }
}

override_data {
  target = data.aws_ssm_parameter.tee_host_instance_profile_arn
  values = { insecure_value = "arn:aws:iam::111111111111:instance-profile/oxide-dev-host" }
}

override_data {
  target = data.aws_ssm_parameter.otel_collector_endpoint
  values = { insecure_value = "http://otel.oxide-tee-dev:4318/v1/metrics" }
}

override_data {
  target = data.aws_ecs_cluster.fleet
  values = { arn = "arn:aws:ecs:us-east-1:111111111111:cluster/oxide-tee-fleet-dev" }
}

override_data {
  target = data.aws_subnet.fleet
  values = { vpc_id = "vpc-0123456789abcdef0" }
}

override_data {
  target = data.aws_region.current
  values = { region = "us-east-1" }
}

variables {
  deployment_env            = "dev"
  account_id                = "111111111111"
  version_name              = "v1"
  instance_type             = "c5.xlarge"
  max_size                  = 4
  router_count              = 1
  drain_grace_seconds       = 30
  deregister_settle_seconds = 0
  fee_juice_low_threshold   = 10
  https_required            = false
  eif_s3_key                = "versions/v1/tag/oxide-tee.eif"
  eif_sha256                = "0000000000000000000000000000000000000000000000000000000000000000"
  bundle_s3_key             = "versions/v1/tag/boot-bundle.tar.gz"
  proxy_image               = "111111111111.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-proxy:tag"
  router_image              = "111111111111.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-router:tag"
  registrar_image           = "111111111111.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-registrar:tag"
}

run "plaintext_fleet_when_https_is_not_required" {
  command = plan

  override_data {
    target = data.aws_ssm_parameters_by_path.fleet
    values = {
      names  = ["/oxide/dev/shared/fleet/eif-bucket", "/oxide/dev/shared/fleet/ecs-cluster", "/oxide/dev/shared/fleet/cloudmap-namespace-id", "/oxide/dev/shared/fleet/cloudmap-namespace-name", "/oxide/dev/shared/fleet/alb-security-group-id", "/oxide/dev/shared/fleet/router-security-group-id", "/oxide/dev/shared/fleet/router-task-role-arn", "/oxide/dev/shared/fleet/router-execution-role-arn", "/oxide/dev/shared/fleet/registrar-role-arn", "/oxide/dev/shared/fleet/registrar-security-group-id", "/oxide/dev/shared/fleet/host-security-group-id", "/oxide/dev/shared/fleet/alarms-topic-arn", "/oxide/dev/shared/fleet/alert-tee-failure-count", "/oxide/dev/shared/fleet/alert-tee-failure-window-minutes", "/oxide/dev/shared/fleet/web-acl-arn", "/oxide/dev/shared/fleet/subnet-ids", "/oxide/dev/shared/fleet/private-subnet-ids"]
      values = ["oxide-tee-eif-dev", "oxide-tee-fleet-dev", "ns-1", "oxide-tee-dev", "sg-alb", "sg-router", "arn:aws:iam::111111111111:role/router", "arn:aws:iam::111111111111:role/router-exec", "arn:aws:iam::111111111111:role/registrar", "sg-registrar", "sg-host", "arn:aws:sns:us-east-1:111111111111:alarms", "15", "5", "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/fleet/1", "subnet-a,subnet-b", "subnet-c,subnet-d"]
    }
  }

  assert {
    condition     = length(aws_lb_listener.https) == 0 && length(aws_route53_record.fleet) == 0
    error_message = "a fleet without HTTPS handles must serve plaintext only"
  }

  assert {
    condition     = one(aws_lb_listener.http.default_action).type == "forward"
    error_message = "a plaintext fleet must forward on port 80"
  }
}

run "complete_https_handles_give_a_record_and_a_403_on_plaintext" {
  command = plan

  variables {
    https_required = true
  }

  override_data {
    target = data.aws_ssm_parameters_by_path.fleet
    values = {
      names  = ["/oxide/dev/shared/fleet/eif-bucket", "/oxide/dev/shared/fleet/ecs-cluster", "/oxide/dev/shared/fleet/cloudmap-namespace-id", "/oxide/dev/shared/fleet/cloudmap-namespace-name", "/oxide/dev/shared/fleet/alb-security-group-id", "/oxide/dev/shared/fleet/router-security-group-id", "/oxide/dev/shared/fleet/router-task-role-arn", "/oxide/dev/shared/fleet/router-execution-role-arn", "/oxide/dev/shared/fleet/registrar-role-arn", "/oxide/dev/shared/fleet/registrar-security-group-id", "/oxide/dev/shared/fleet/host-security-group-id", "/oxide/dev/shared/fleet/alarms-topic-arn", "/oxide/dev/shared/fleet/alert-tee-failure-count", "/oxide/dev/shared/fleet/alert-tee-failure-window-minutes", "/oxide/dev/shared/fleet/web-acl-arn", "/oxide/dev/shared/fleet/subnet-ids", "/oxide/dev/shared/fleet/private-subnet-ids", "/oxide/dev/shared/fleet/acm-certificate-arn", "/oxide/dev/shared/fleet/route53-zone-id", "/oxide/dev/shared/fleet/domain-name"]
      values = ["oxide-tee-eif-dev", "oxide-tee-fleet-dev", "ns-1", "oxide-tee-dev", "sg-alb", "sg-router", "arn:aws:iam::111111111111:role/router", "arn:aws:iam::111111111111:role/router-exec", "arn:aws:iam::111111111111:role/registrar", "sg-registrar", "sg-host", "arn:aws:sns:us-east-1:111111111111:alarms", "15", "5", "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/fleet/1", "subnet-a,subnet-b", "subnet-c,subnet-d", "arn:aws:acm:us-east-1:111111111111:certificate/1", "Z1", "dev.example.test"]
    }
  }

  assert {
    condition     = length(aws_lb_listener.https) == 1 && aws_route53_record.fleet[0].name == "v1.dev.example.test"
    error_message = "a fleet with HTTPS handles must have the HTTPS listener and the version record"
  }

  assert {
    condition     = one(aws_lb_listener.http.default_action).type == "fixed-response"
    error_message = "plaintext must be refused once HTTPS exists"
  }

  assert {
    condition     = output.enclave_url == "https://v1.dev.example.test/rpc"
    error_message = "the enclave url must be the HTTPS one"
  }
}

run "partial_https_handles_stop_the_plan" {
  command = plan

  override_data {
    target = data.aws_ssm_parameters_by_path.fleet
    values = {
      names  = ["/oxide/dev/shared/fleet/eif-bucket", "/oxide/dev/shared/fleet/ecs-cluster", "/oxide/dev/shared/fleet/cloudmap-namespace-id", "/oxide/dev/shared/fleet/cloudmap-namespace-name", "/oxide/dev/shared/fleet/alb-security-group-id", "/oxide/dev/shared/fleet/router-security-group-id", "/oxide/dev/shared/fleet/router-task-role-arn", "/oxide/dev/shared/fleet/router-execution-role-arn", "/oxide/dev/shared/fleet/registrar-role-arn", "/oxide/dev/shared/fleet/registrar-security-group-id", "/oxide/dev/shared/fleet/host-security-group-id", "/oxide/dev/shared/fleet/alarms-topic-arn", "/oxide/dev/shared/fleet/alert-tee-failure-count", "/oxide/dev/shared/fleet/alert-tee-failure-window-minutes", "/oxide/dev/shared/fleet/web-acl-arn", "/oxide/dev/shared/fleet/subnet-ids", "/oxide/dev/shared/fleet/private-subnet-ids", "/oxide/dev/shared/fleet/acm-certificate-arn"]
      values = ["oxide-tee-eif-dev", "oxide-tee-fleet-dev", "ns-1", "oxide-tee-dev", "sg-alb", "sg-router", "arn:aws:iam::111111111111:role/router", "arn:aws:iam::111111111111:role/router-exec", "arn:aws:iam::111111111111:role/registrar", "sg-registrar", "sg-host", "arn:aws:sns:us-east-1:111111111111:alarms", "15", "5", "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/fleet/1", "subnet-a,subnet-b", "subnet-c,subnet-d", "arn:aws:acm:us-east-1:111111111111:certificate/1"]
    }
  }

  expect_failures = [aws_lb.fleet]
}

run "missing_https_handles_stop_the_plan_when_required" {
  command = plan

  variables {
    https_required = true
  }

  override_data {
    target = data.aws_ssm_parameters_by_path.fleet
    values = {
      names  = ["/oxide/dev/shared/fleet/eif-bucket", "/oxide/dev/shared/fleet/ecs-cluster", "/oxide/dev/shared/fleet/cloudmap-namespace-id", "/oxide/dev/shared/fleet/cloudmap-namespace-name", "/oxide/dev/shared/fleet/alb-security-group-id", "/oxide/dev/shared/fleet/router-security-group-id", "/oxide/dev/shared/fleet/router-task-role-arn", "/oxide/dev/shared/fleet/router-execution-role-arn", "/oxide/dev/shared/fleet/registrar-role-arn", "/oxide/dev/shared/fleet/registrar-security-group-id", "/oxide/dev/shared/fleet/host-security-group-id", "/oxide/dev/shared/fleet/alarms-topic-arn", "/oxide/dev/shared/fleet/alert-tee-failure-count", "/oxide/dev/shared/fleet/alert-tee-failure-window-minutes", "/oxide/dev/shared/fleet/web-acl-arn", "/oxide/dev/shared/fleet/subnet-ids", "/oxide/dev/shared/fleet/private-subnet-ids"]
      values = ["oxide-tee-eif-dev", "oxide-tee-fleet-dev", "ns-1", "oxide-tee-dev", "sg-alb", "sg-router", "arn:aws:iam::111111111111:role/router", "arn:aws:iam::111111111111:role/router-exec", "arn:aws:iam::111111111111:role/registrar", "sg-registrar", "sg-host", "arn:aws:sns:us-east-1:111111111111:alarms", "15", "5", "arn:aws:wafv2:us-east-1:111111111111:regional/webacl/fleet/1", "subnet-a,subnet-b", "subnet-c,subnet-d"]
    }
  }

  expect_failures = [aws_lb.fleet]
}
