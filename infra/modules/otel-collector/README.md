# otel-collector

The env's private OpenTelemetry collector: one Fargate task that receives OTLP/HTTP metrics from Oxide services and forwards them to CloudWatch metrics through the `awsemf` exporter and, when the env opts in, to the global Aztec collector through OTLP/HTTP. When the env opts in, the collector also receives OTLP/HTTP logs from the log forwarder ([modules/log-forwarder](../log-forwarder/)) and sends them to the global collector only (see [Global log forwarding](#global-log-forwarding)). Services export with `@oxide/telemetry` to the endpoint published at `<ssmRoot>/<env>/shared/otel/collector-endpoint`; the collector's task role is the account's only metric-write identity, so services hold no metric permissions.

The image is the upstream Contrib release, pinned by digest. Terraform renders the whole config ([config.yaml.tftpl](./config.yaml.tftpl)) into the task's `OTEL_CONFIG` variable, so a config change is a plain Terraform diff and no image is built. The collector adds `deployment.environment.name` when a service leaves it out, and sets `service.version=unknown` when the version is missing, because awsemf silently drops a metric that lacks a declared dimension. CloudWatch dimensions are limited to the sets in `metric_declarations`: every metric gets the service, environment and version, and some metrics also get a breakdown or a set without the version, so alarms keep working across releases. Units are converted for CloudWatch in the same config: plain UCUM units map directly, and `{annotation}` units become `Count`.

Two accepted limitations, documented in the config template: awsemf exposes no exporter sending queue (delivery is synchronous with AWS SDK retries; the batch processor is the only buffering), and cumulative counters lose their first observation per producer run to the delta baseline — which is why the e2e verification metric is a gauge.

Producers reach the collector at a Cloud Map private DNS name (no load balancer; the OTLP exporter's retries absorb the brief DNS gap when the task is replaced). Ingress is an explicit allowlist: the producer security groups, the CIDRs of peered VPCs, whose private-hosted-zone associations this module also creates, and client CIDRs. The root (`infra/root/otel_collector.tf`) applies before the units, so it allows the env's service and host subnet CIDRs and publishes the collector security group at `<ssmRoot>/<env>/shared/otel/collector-security-group-id`; each producer unit adds an egress rule to it.

Self-observability is one heartbeat: the collector scrapes its own internal metrics and drops everything except `otelcol_process_uptime`, exported to the `Oxide/Collector` namespace and watched by a missing-data alarm (`treat_missing_data = breaching`). A dead task, a broken exporter, bad credentials, or a CloudWatch delivery failure all stop the heartbeat.

## Global metrics forwarding

Set `global_otel_endpoint` to `https://otel.aztec-labs.com` to render the `metrics/global` pipeline. The root passes `globalOtelEndpoint` from `environments/profiles/<env>.json`. The pipeline sends a copy of all application metrics to that URL. With the input null, the module renders no global pipeline, references no secret, and grants no SSM or KMS access, so the env stays CloudWatch-only. The CloudWatch application pipeline and internal heartbeat pipeline stay in place either way. The global copy keeps the original metric units, converts delta sums and histograms to cumulative (Prometheus does not ingest delta), adds `project=oxide`, and adds missing AWS account and region attributes. It does not label all producers as ECS workloads because producers can also run on EC2.

The global pipeline fills a missing `cloud.platform` from the service's deployed role:

| Service                  | Platform     | Deployment definition                                                 |
| ------------------------ | ------------ | --------------------------------------------------------------------- |
| `oxide-tee-router`       | `aws_ecs`    | `infra/tee/services/runtime.tf` (Fargate task)                        |
| `oxide-tee-registrar`    | `aws_ecs`    | `infra/tee/services/runtime.tf` (Fargate task)                        |
| `oxide-l1-observer`      | `aws_lambda` | Not deployed                                                          |
| `oxide-resolver-gateway` | `aws_lambda` | `infra/resolver/runtime/gateway.tf`                                   |
| `oxide-relayer`          | `aws_ec2`    | `infra/relayer/runtime/host.tf`                                       |
| `oxide-resolver-watcher` | `aws_ec2`    | `infra/resolver/runtime/watcher.tf`                                   |

Producer-supplied values take precedence. Unknown service names and the combined/local `oxide-resolver` mode remain unset. Update the mapping when a service moves platforms. These are deployment fallbacks, not runtime detection. The CloudWatch pipeline does not apply this transform.

Before the root apply, create `<ssmRoot>/<env>/secrets/global-otel-api-key` as an SSM `SecureString` in the collector's AWS account and region. Store the raw token supplied by the observability operator, without a `Bearer ` prefix or a trailing newline. Use the AWS-managed SSM key (`alias/aws/ssm`). Customer-managed keys are not supported.

This parameter is an operator-managed exception to the non-secret `ssm-params` module. Do not add the token to that module, Terraform variables, or an SSM data source. ECS reads the parameter at startup through its execution role and injects `GLOBAL_OTEL_API_KEY`. Terraform holds only the parameter ARN and the collector's environment-variable reference. A missing parameter or denied access prevents new tasks from starting, including their CloudWatch pipeline. To recover, remove `globalOtelEndpoint` from the env's profile and apply the root; that removes the secret reference and the task starts without the token.

After token rotation, force a new deployment and wait for replacement tasks to become stable. A parameter update does not change the environment of a running task:

```sh
aws ecs update-service --cluster oxide-otel-collector-<env> --service oxide-otel-collector-<env> --force-new-deployment --region <region>
aws ecs wait services-stable --cluster oxide-otel-collector-<env> --services oxide-otel-collector-<env> --region <region>
```

The global exporter has a 16 MiB in-memory queue and retries transient failures for up to five minutes. A full queue, a permanent rejection such as HTTP 401, or a task replacement can lose global copies. The separate batch processor and non-blocking queue limit coupling to CloudWatch, but both pipelines share the task's CPU and memory. The CloudWatch heartbeat does not prove global delivery; check collector export errors and confirm the verification metric at the global backend.

## Global log forwarding

The same `global_otel_endpoint` input renders the `logs/global` pipeline. The root also creates the log forwarder only when the profile sets `globalOtelEndpoint`. Services do not change, and CloudWatch keeps all of its logs:

1. An account-level CloudWatch Logs subscription filter policy sends every log batch in the env's account and Region to the forwarder Lambda (`oxide-log-forwarder-<env>`).
2. The forwarder runs in the service subnets. It sends each batch as one OTLP/HTTP JSON request to `http://collector.oxide-otel-<env>.internal:4318/v1/logs`. It sets `service.name` and `cloud.platform` from the log group name, and it gives the severity of pino JSON lines (`LOG_JSON=1`). An unknown log group keeps its name as `service.name`.
3. The `logs/global` pipeline adds the same resource attributes as the global metrics (`project=oxide`, the environment, and the AWS account and Region) and sends the records through its own exporter, `otlphttp/global_logs`, with its own 32 MiB queue. A log backlog thus cannot fill the metrics queue. There is no CloudWatch logs exporter, because it would write each record again.

The policy does not forward the forwarder's own log group, because that makes a loop. It also does not forward the collector's process log group and the two EMF groups: collector export errors would go back into the collector when the global endpoint is down, and EMF documents are metrics, not logs.

Delivery is at least once and best effort. When the collector refuses a batch, the forwarder fails and Lambda retries the invocation, so a record can arrive two times. After the collector accepts a batch, the same queue and retry limits as the global metrics apply. Both pipelines share one `memory_limiter`, so a large log burst can also refuse metrics; the task has 1024 MiB for this reason.

## Verification runbook

After an apply, verify the pipeline end to end before any service depends on it:

1. The VPC hosts carry no build tooling, so run the script locally through an SSM port-forwarding session. A relayer host is a suitable jump target — its subnet is on the collector's ingress allowlist, its security group allows egress to the collector, and the tunnel's traffic originates from it:

   ```sh
   aws ssm start-session --target <relayer-host-instance-id> \
     --document-name AWS-StartPortForwardingSessionToRemoteHost \
     --parameters host=collector.oxide-otel-<env>.internal,portNumber=4318,localPortNumber=4318
   yarn workspace @oxide/scripts ops:telemetry-e2e-verification http://localhost:4318/v1/metrics
   ```

2. Confirm the metric in CloudWatch: namespace `Oxide`, metric `oxide.telemetry.e2e_verification`, dimensions `service.name=oxide-telemetry-e2e-verification`, `deployment.environment.name=<env>`, `service.version=0.0.0`.
3. Confirm the same verification metric in global Prometheus, with `project="oxide"` and the expected environment and service labels. Ask the observability operator to check `oxide_telemetry_e2e_verification{project="oxide"}` and verify no authentication or export failures appear in the collector logs.
4. Confirm log delivery. The heartbeat does not prove log delivery. Find a recent line of a service in its CloudWatch log group, then query `{project="oxide"}` in the global Grafana Loki and find the same line. If it is missing, examine the forwarder's log group `/aws/lambda/oxide-log-forwarder-<env>` and the collector logs for export errors.
5. Exercise the alarm: scale the ECS service to zero (`aws ecs update-service --cluster oxide-otel-collector-<env> --service oxide-otel-collector-<env> --desired-count 0`); a stopped task alone is replaced before the missing-data window expires. Wait for `oxide-otel-collector-heartbeat-<env>` to go ALARM, restore `--desired-count 1`, and confirm it returns to OK. The scale-down is temporary drift from Terraform state; the restore is part of the procedure.

## Module checks

Run the Terraform checks from this module directory:

```sh
terraform init -backend=false
terraform validate
```

## Upgrading the collector

Change the `collector_image` default (or override): pull the new tag, read its digest with `docker inspect --format='{{index .RepoDigests 0}}' otel/opentelemetry-collector-contrib:<tag>`, and validate the rendered config against the new binary before the apply: `docker run --rm -e OTEL_CONFIG="$(cat <rendered-config>)" otel/opentelemetry-collector-contrib:<tag> validate --config=env:OTEL_CONFIG`. The heartbeat metric name (`otelcol_process_uptime`) is pinned in `main.tf`; confirm it still exists on the new version's `:8888` Prometheus endpoint.

## Inputs

`env_name`, `account_id`, `ssm_prefix`, `region`, `vpc_id`, `subnet_ids`, `producer_security_group_ids`, `alarm_sns_topic_arn` (required); `client_cidrs`, `peer_vpcs`, `collector_image`, `otlp_port` (default 4318), `desired_count` (default 1), `global_otel_endpoint` (default null, disables global forwarding), `tags`.

## Outputs

`metrics_endpoint_url`, `logs_endpoint_url`, `log_group_names`, `dns_name`, `namespace_id`, `security_group_id`, `ecs_cluster_name`, `ecs_service_name`, `task_role_arn`.
