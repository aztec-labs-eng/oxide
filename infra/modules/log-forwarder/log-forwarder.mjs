// Receives CloudWatch Logs subscription batches and sends each batch to the env's OTel collector as one
// OTLP/HTTP JSON logs request. The collector adds the project, environment, and cloud attributes, and sends
// the records to the global Aztec collector. A thrown error makes Lambda retry the asynchronous invocation.
import { gunzipSync } from 'node:zlib';

// The services that write to CloudWatch, by the log group names that the infra roots create. A group that is
// not in this list keeps its name as the service name, so the forwarder drops no record.
const SERVICES = [
  [/^\/oxide\/tee\/[^/]+\/router$/, 'oxide-tee-router', 'aws_ecs'],
  [/^\/oxide\/tee\/[^/]+\/registrar$/, 'oxide-tee-registrar', 'aws_ecs'],
  [/^\/oxide\/relayer\/[^/]+\/[^/]+$/, 'oxide-relayer', 'aws_ec2'],
  [/^\/oxide\/resolver\/[^/]+\/[^/]+\/watcher$/, 'oxide-resolver-watcher', 'aws_ec2'],
  // Lambda writes to /aws/lambda/<function name>. The resolver function names can use a hashed short form
  // of the unit name, so these match only the prefix and the suffix.
  [/^\/aws\/lambda\/oxide-resolver-.+-gateway$/, 'oxide-resolver-gateway', 'aws_lambda'],
  [/^\/aws\/lambda\/oxide-resolver-.+-origin-authorizer$/, 'oxide-resolver-origin-authorizer', 'aws_lambda'],
  [/^\/aws\/lambda\/oxide-l1-observer-[^/]+$/, 'oxide-l1-observer', 'aws_lambda'],
  [/^\/aws\/apigateway\/oxide-resolver-/, 'oxide-resolver-api', undefined],
];

// ECS Container Insights writes performance EMF documents to these groups. They are metrics, not logs, and the
// account policy cannot exclude them because it accepts only exact names.
const SKIPPED_PREFIXES = ['/aws/ecs/containerinsights/'];

// Pino level numbers, including the @aztec/foundation `verbose` level, as OTLP severities.
const SEVERITIES = {
  10: [1, 'TRACE'],
  20: [5, 'DEBUG'],
  25: [7, 'VERBOSE'],
  30: [9, 'INFO'],
  40: [13, 'WARN'],
  50: [17, 'ERROR'],
  60: [21, 'FATAL'],
};

const string = value => ({ stringValue: value });
const attribute = (key, value) => ({ key, value: Array.isArray(value) ? { arrayValue: { values: value.map(string) } } : string(value) });

export function service(logGroup) {
  const match = SERVICES.find(([pattern]) => pattern.test(logGroup));
  return match ? { name: match[1], platform: match[2] } : { name: logGroup };
}

export function severity(message) {
  if (!message.startsWith('{')) return {};
  let level;
  try {
    level = JSON.parse(message).level;
  } catch {
    return {};
  }
  const known = SEVERITIES[level];
  return known ? { severityNumber: known[0], severityText: known[1] } : {};
}

export function toOtlp({ logGroup, logStream, logEvents }) {
  const { name, platform } = service(logGroup);
  const resource = [attribute('service.name', name), attribute('aws.log.group.names', [logGroup])];
  if (platform) resource.push(attribute('cloud.platform', platform));
  return {
    resourceLogs: [{
      resource: { attributes: resource },
      scopeLogs: [{
        scope: { name: 'oxide-log-forwarder' },
        logRecords: logEvents.map(event => ({
          timeUnixNano: (BigInt(event.timestamp) * 1_000_000n).toString(),
          ...severity(event.message),
          body: string(event.message),
          attributes: [attribute('aws.log.stream.names', [logStream]), attribute('log.record.uid', event.id)],
        })),
      }],
    }],
  };
}

export function createHandler({ url, fetch = globalThis.fetch, timeoutMs = 10_000 }) {
  return async event => {
    const batch = JSON.parse(gunzipSync(Buffer.from(event.awslogs.data, 'base64')).toString('utf8'));
    // CloudWatch Logs sends a control message to check that the destination is reachable.
    if (batch.messageType !== 'DATA_MESSAGE') return;
    if (SKIPPED_PREFIXES.some(prefix => batch.logGroup.startsWith(prefix))) return;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toOtlp(batch)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Collector answered HTTP ${response.status}: ${text.slice(0, 200)}`);
  };
}

export const handler = createHandler({ url: process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT });
