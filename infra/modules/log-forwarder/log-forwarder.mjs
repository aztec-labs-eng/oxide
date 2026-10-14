// Forwards CloudWatch Logs subscription batches to the env collector as OTLP/HTTP JSON. A throw makes Lambda retry.
import { gunzipSync } from 'node:zlib';

// Unknown log groups keep their name as service.name.
const SERVICES = [
  [/^\/oxide\/tee\/[^/]+\/router$/, 'oxide-tee-router', 'aws_ecs'],
  [/^\/oxide\/tee\/[^/]+\/registrar$/, 'oxide-tee-registrar', 'aws_ecs'],
  [/^\/oxide\/relayer\/[^/]+\/[^/]+$/, 'oxide-relayer', 'aws_ec2'],
  [/^\/oxide\/resolver\/[^/]+\/[^/]+\/watcher$/, 'oxide-resolver-watcher', 'aws_ec2'],
  // Resolver function names can be hashed.
  [/^\/aws\/lambda\/oxide-resolver-.+-gateway$/, 'oxide-resolver-gateway', 'aws_lambda'],
  [/^\/aws\/lambda\/oxide-resolver-.+-origin-authorizer$/, 'oxide-resolver-origin-authorizer', 'aws_lambda'],
  [/^\/aws\/lambda\/oxide-l1-observer-[^/]+$/, 'oxide-l1-observer', 'aws_lambda'],
  [/^\/aws\/apigateway\/oxide-resolver-/, 'oxide-resolver-api', undefined],
];

// Container Insights metric documents. The account policy excludes only exact names.
const SKIPPED_PREFIXES = ['/aws/ecs/containerinsights/'];

// Pino levels, with foundation's `verbose`, as OTLP severities.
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
