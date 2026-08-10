import { Metrics, initTelemetry } from '@oxide/telemetry';

// Sends one datapoint through the env's private OTel collector, to verify the
// collector-to-CloudWatch pipeline end to end. The collector is not reachable from outside the VPC;
// run this locally through an SSM port-forwarding session (see modules/otel-collector/README.md).
//
// The endpoint is the full metrics URL published at /oxide/<env>/shared/otel/collector-endpoint.
//
// @oxide/telemetry contains exporter failures by design (a warning, never a throw), so the script
// probes the endpoint directly first and fails loudly when the collector is unreachable. A zero exit
// still only means the collector accepted the datapoint — the verification completes in CloudWatch:
// namespace `Oxide`, metric `oxide.telemetry.e2e_verification`.

async function main() {
  const endpoint = process.argv[2] ?? process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  if (!endpoint) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:telemetry-e2e-verification <collector-metrics-url>\n' +
        '(or set OTEL_EXPORTER_OTLP_METRICS_ENDPOINT)',
    );
  }

  // An empty body is a valid, empty OTLP export request; any HTTP success proves DNS resolution,
  // the security-group path, and a listening collector.
  const probe = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-protobuf' },
    body: new Uint8Array(),
  });
  if (!probe.ok) {
    throw new Error(`Collector probe failed: HTTP ${probe.status} from ${endpoint}`);
  }

  const telemetry = await initTelemetry({
    serviceName: 'oxide-telemetry-e2e-verification',
    // service.version is part of the CloudWatch dimension set, so every producer must supply it.
    serviceVersion: '0.0.0',
    metricsEndpoint: endpoint,
  });
  if (!telemetry.isEnabled()) {
    throw new Error(`Telemetry did not initialize for endpoint ${endpoint}`);
  }

  telemetry.getMeter('oxide-telemetry-e2e-verification').createGauge(Metrics.TELEMETRY_E2E_VERIFICATION).record(1);
  await telemetry.flush();
  await telemetry.stop();

  console.log(`Sent 1 oxide.telemetry.e2e_verification datapoint to ${endpoint}`);
  console.log(
    'Confirm in CloudWatch metrics: namespace Oxide, metric oxide.telemetry.e2e_verification, ' +
      'dimensions service.name=oxide-telemetry-e2e-verification / deployment.environment.name=<env> / service.version=0.0.0.',
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
