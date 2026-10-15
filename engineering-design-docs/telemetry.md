# Application metrics delivery

Oxide services send OTLP/HTTP metrics to the private collector in their deployment environment. The collector sends each application metric to CloudWatch for Oxide operations. Each environment can also opt in to a second destination: the global Aztec collector at `https://otel.aztec-labs.com`, which feeds the shared Grafana. Services do not need the global endpoint token, and an environment without the opt-in stays CloudWatch-only.

The two destinations use separate processing pipelines. CloudWatch retains its metric dimensions and unit conversion. The global copy converts delta sums and histograms to cumulative values for Prometheus, retains the original units and carries the Oxide project, deployment environment, and available cloud and service identity. The internal collector heartbeat remains in CloudWatch. The global pipeline also fills a missing cloud platform from a mapping of known service deployment roles. Producer-supplied platform values take precedence; unknown services remain unset. Update the mapping when deployment roles change.

ECS injects the global endpoint token from an operator-managed SSM SecureString when the collector task starts. The token is not part of Terraform state or rendered collector configuration. Token changes require replacement tasks. Each environment must have its parameter before rollout. The global destination must be `https://otel.aztec-labs.com`.

An environment that sends to the global collector also sends the AWS-native CloudWatch metrics of its own resources there. An exporter in the collector task reads them, so Grafana needs no AWS access. It selects resources by their `Environment` tag, because environments can share an account.

Global delivery uses a bounded in-memory queue and retries. It is best effort, not durable storage: task replacement, authentication failure, queue overflow, or an extended outage can lose copies. Both destinations share one collector task and its resource limits. The CloudWatch heartbeat verifies only the CloudWatch path.

See the [collector runbook](../infra/modules/otel-collector/README.md) for provisioning, rotation, and verification.
