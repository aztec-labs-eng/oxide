---
name: add-telemetry
description: Add metrics to an Oxide component with @oxide/telemetry. Use when instrumenting a service or job, adding metrics to the registry, or wiring alarms and dashboards on Oxide metrics.
---

# Add telemetry to an Oxide component

Every Oxide component exports metrics the same way:

```text
component (@oxide/telemetry) → private OTel collector (per env) → CloudWatch namespace `Oxide`
```

The collector's task role is the account's only metric-write identity. Never give a component `cloudwatch:PutMetricData` or any backend SDK. Never publish the same signal through two paths.

Two proven references:

- **Long-running service**: tee-router — `yarn-project/tee-router/src/main.ts` (lifecycle) and `router_telemetry.ts` (instruments).
- **Short-lived job**: registrar — `yarn-project/deploy-lib/src/fleet_balances.ts`.

## 1. Register the metrics

All metrics and attributes are defined centrally in `yarn-project/telemetry/src/metrics.ts` and `attributes.ts`. Follow "Adding metrics" in `yarn-project/telemetry/README.md`: dotted `oxide.<component>.<signal>` names, finite attribute domains, a privacy rationale, ascending histogram boundaries.

Instrument choice matters because the backend is CloudWatch EMF with delta temporality:

- Levels ("current X") must be gauges, never up-down counters (deltas would turn the level into a rate of change). Observable gauges for services, synchronous gauges for jobs.
- Histograms arrive as count/sum/min/max — no percentiles.
- Never use unbounded or user-linkable values as attributes (IDs, addresses, IPs, raw error text). Those go in structured logs.

## 2. Instrument the component

Initialize once with the service name; create instruments once, not per measurement.

- **Service**: `await initTelemetry({ serviceName })`. The deploy sets the version through `OTEL_RESOURCE_ATTRIBUTES=service.version=<v>`. On shutdown call `stop()` behind a short timeout race so a hung exporter cannot block exit.
- **Job/Lambda**: `await initTelemetry({ serviceName, serviceVersion })`, record, then `flush()`. Never `stop()` — the client must survive warm re-invocations.

With no endpoint configured (local dev, external operators) the client is a no-op. Telemetry calls contain their own failures; they never throw into request paths.

## 3. Wire the deployment

- Endpoint: set `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` on the task/function from the shared SSM param (`shared.otelCollectorEndpoint` in the deploy, published at `/oxide/<env>/shared/otel/collector-endpoint`).
- Network: add the component's security group to `producer_security_group_ids` in `infra/bootstrap/main.tf` (the collector ingress allowlist).
- Docker: the image must copy and build the `yarn-project/telemetry` workspace (see the tee-registrar Dockerfile).

## 4. Dimensions, alarms, dashboards

The collector config (`infra/modules/otel-collector/config.yaml.tftpl`) declares which attribute sets become CloudWatch dimensions. The catch-all gives every metric `[service.name, deployment.environment.name, service.version]`. Add a declaration only for a bounded attribute breakdown, or for a non-default set (example: the registrar ETH gauge gets a version-free set because its env-level alarm must not fragment per version).

- CloudWatch alarms cannot use SEARCH — each alarm binds to one exact dimension set. Per-version alarms are created imperatively in `yarn-project/scripts/src/fleet/fleet_infra.ts` (and deleted by teardown); env-level alarms live in Terraform.
- Pick the treat-missing-data policy deliberately: `breaching` turns a periodically exported gauge into a missing-telemetry alert; `ignore` suits sparse gauges; `notBreaching` suits idle-quiet counters.
- Dashboards can use SEARCH / Metrics Insights, so one env-stable Terraform dashboard covers all versions (see `infra/modules/tee-fleet/dashboard.tf`).

## 5. Verify

- Config change? Validate the rendered collector config against the pinned image (procedure in `infra/modules/otel-collector/README.md`).
- Pipeline: `yarn workspace @oxide/scripts ops:telemetry-e2e-verification` sends a synthetic datapoint through the env's collector.
- Confirm the datapoints and dimensions in CloudWatch namespace `Oxide`, and exercise new alarms deliberately before trusting them.
