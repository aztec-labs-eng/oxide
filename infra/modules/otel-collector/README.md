# otel-collector

The env's private OpenTelemetry collector: one Fargate task that receives OTLP/HTTP metrics from Oxide services and forwards them to CloudWatch metrics through the `awsemf` exporter. Services export with `@oxide/telemetry` to the endpoint published at `/oxide/<env>/shared/otel/collector-endpoint`; the collector's task role is the account's only metric-write identity, so services hold no metric permissions.

The image is the upstream Contrib release pinned by digest, unmodified. The whole collector configuration is rendered by Terraform ([config.yaml.tftpl](./config.yaml.tftpl)) into the task definition's `OTEL_CONFIG` environment variable, so a config change is a plain Terraform diff and no image is ever built. The collector stamps `deployment.environment.name` authoritatively and bounds CloudWatch dimensions to declared sets: every metric gets `service.name` / `deployment.environment.name` / `service.version`, the tee-router request/failure metrics additionally get their bounded attribute breakdowns (route, status code, outcome, failure kind), and the registrar ETH balance additionally gets a version-free set for the env-level low-balance alarm (every version's registrar reports the same shared key). A producer that omits its version lands as `service.version=unknown` (awsemf would otherwise silently skip extraction). Units are normalized for CloudWatch in the same config: plain UCUM units translate natively, `{annotation}` units become `Count`.

Two accepted limitations, documented in the config template: awsemf exposes no exporter sending queue (delivery is synchronous with AWS SDK retries; the batch processor is the only buffering), and cumulative counters lose their first observation per producer run to the delta baseline — which is why the e2e verification metric is a gauge.

Producers reach the collector at a Cloud Map private DNS name (no load balancer; the OTLP exporter's retries absorb the brief DNS gap when the task is replaced). Ingress is an explicit allowlist: the producer security groups plus the CIDRs of peered VPCs, whose private-hosted-zone associations this module also creates.

Self-observability is one heartbeat: the collector scrapes its own internal metrics and drops everything except `otelcol_process_uptime`, exported to the `Oxide/Collector` namespace and watched by a missing-data alarm (`treat_missing_data = breaching`). A dead task, a broken exporter, bad credentials, or a CloudWatch delivery failure all stop the heartbeat.

## Verification runbook

After an apply, verify the pipeline end to end before any service depends on it:

1. The VPC hosts carry no build tooling, so run the script locally through an SSM port-forwarding session. The svc host is a suitable jump target — its security group is on the collector's ingress allowlist and the tunnel's traffic originates from it:

   ```sh
   aws ssm start-session --target <svc-host-instance-id> \
     --document-name AWS-StartPortForwardingSessionToRemoteHost \
     --parameters host=collector.oxide-otel-<env>.internal,portNumber=4318,localPortNumber=4318
   yarn workspace @oxide/scripts ops:telemetry-e2e-verification http://localhost:4318/v1/metrics
   ```

2. Confirm the metric in CloudWatch: namespace `Oxide`, metric `oxide.telemetry.e2e_verification`, dimensions `service.name=oxide-telemetry-e2e-verification`, `deployment.environment.name=<env>`, `service.version=0.0.0`.
3. Exercise the alarm: scale the ECS service to zero (`aws ecs update-service --cluster oxide-otel-collector-<env> --service oxide-otel-collector-<env> --desired-count 0`); a stopped task alone is replaced before the missing-data window expires. Wait for `oxide-otel-collector-heartbeat-<env>` to go ALARM, restore `--desired-count 1`, and confirm it returns to OK. The scale-down is temporary drift from Terraform state; the restore is part of the procedure.

## Upgrading the collector

Change the `collector_image` default (or override): pull the new tag, read its digest with `docker inspect --format='{{index .RepoDigests 0}}' otel/opentelemetry-collector-contrib:<tag>`, and validate the rendered config against the new binary before the apply: `docker run --rm -e OTEL_CONFIG="$(cat <rendered-config>)" otel/opentelemetry-collector-contrib:<tag> validate --config=env:OTEL_CONFIG`. The heartbeat metric name (`otelcol_process_uptime`) is pinned in `main.tf`; confirm it still exists on the new version's `:8888` Prometheus endpoint.

## Inputs

`env_name`, `account_id`, `region`, `vpc_id`, `subnet_ids`, `producer_security_group_ids`, `alarm_sns_topic_arn` (required); `peer_vpcs`, `collector_image`, `otlp_port` (default 4318), `desired_count` (default 1), `tags`.

## Outputs

`metrics_endpoint_url`, `dns_name`, `namespace_id`, `security_group_id`, `ecs_cluster_name`, `ecs_service_name`, `task_role_arn`.
