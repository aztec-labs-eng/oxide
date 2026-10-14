# Telemetry delivery

This document describes how Oxide sends application metrics and application logs to their destinations.

## Metrics

Oxide services send OTLP/HTTP metrics to the private collector in their deployment environment. The collector sends each application metric to CloudWatch for Oxide operations. Each environment can also opt in to a second destination: the global Aztec collector at `https://otel.aztec-labs.com`, which feeds the shared Grafana. Services do not need the global endpoint token, and an environment without the opt-in stays CloudWatch-only.

The two destinations use separate processing pipelines. CloudWatch retains its metric dimensions and unit conversion. The global copy converts delta sums and histograms to cumulative values for Prometheus, retains the original units and carries the Oxide project, deployment environment, and available cloud and service identity. The internal collector heartbeat remains in CloudWatch. The global pipeline also fills a missing cloud platform from a mapping of known service deployment roles. Producer-supplied platform values take precedence; unknown services remain unset. Update the mapping when deployment roles change.

ECS injects the global endpoint token from an operator-managed SSM SecureString when the collector task starts. The token is not part of Terraform state or rendered collector configuration. Token changes require replacement tasks. Each environment must have its parameter before rollout. The global destination must be `https://otel.aztec-labs.com`.

Global delivery uses a bounded in-memory queue and retries. It is best effort, not durable storage: task replacement, authentication failure, queue overflow, or an extended outage can lose copies. Both destinations share one collector task and its resource limits. The CloudWatch heartbeat verifies only the CloudWatch path.

## Logs

Oxide services write their logs to stdout and stderr. The platform of each service writes them to a CloudWatch log group. CloudWatch is the record of the logs, and its log groups and retention do not change. The services that use the Aztec logger write pino JSON lines (`LOG_JSON=1`), so each line has a level.

When an environment opts in to the global destination, it also sends a copy of its logs to the global Aztec collector, which feeds Loki in the shared Grafana. The switch is the same one as for global metrics. Services do not change for this:

1. An account-level CloudWatch Logs subscription filter policy sends the log batches of all log groups in the environment's account and Region to a forwarder Lambda. Log groups that the units create later are also included.
2. The forwarder sends each batch to the private collector of the environment as OTLP logs. It identifies the service from the log group name. A log group that it does not know keeps its name as the service name, so no log is dropped. For a pino JSON line, it gives the severity from the pino level. The record body is always the original line.
3. The collector adds the Oxide project, the deployment environment, and the cloud attributes, as for global metrics. It sends the logs only to the global collector, through a queue that is separate from the metrics queue.

The policy does not forward these log groups:

- The forwarder's own log group, because that makes a loop.
- The collector's process log group. When the global destination is down, the collector writes export errors, and these errors would go back into the collector.
- The collector's two EMF log groups. They contain metric documents, not logs.

The forwarder also drops the batches of the ECS Container Insights log groups (`/aws/ecs/containerinsights/`). They also contain metric documents, and the policy cannot exclude them because their names include the TEE fleet ID.

Log delivery is best effort and at least once. When the collector refuses a batch, the forwarder fails and Lambda retries it, so Grafana can show a log line two times. A long outage of the collector or of the global destination can lose copies; CloudWatch keeps the record. Logs and metrics share one collector task and its memory limit, so a large log burst can also delay metrics. The CloudWatch heartbeat does not verify log delivery.

The TEE host software and the enclave do not write to CloudWatch, so their logs are not forwarded. Each TEE host pool has a host log group, but no process writes to it now. If a later change writes TEE host logs to CloudWatch, the policy also forwards them.

See the [collector runbook](../infra/modules/otel-collector/README.md) for provisioning, rotation, and verification.
