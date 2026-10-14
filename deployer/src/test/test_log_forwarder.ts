import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

type Handler = (event: { awslogs: { data: string } }) => Promise<void>;
type Fetch = (url: string, init: { headers: Record<string, string>; body: string }) => Promise<Response>;

const modulePath = fileURLToPath(new URL('../../../infra/modules/log-forwarder/log-forwarder.mjs', import.meta.url));
const { createHandler, service } = await import(modulePath) as {
  createHandler: (options: { url: string; fetch: Fetch }) => Handler;
  service: (logGroup: string) => { name: string; platform?: string };
};

const event = (batch: Record<string, unknown>) => ({ awslogs: { data: gzipSync(JSON.stringify(batch)).toString('base64') } });

function recorder(status = 200) {
  const requests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const fetch: Fetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response('{}', { status });
  };
  return { requests, fetch };
}

test('log forwarder maps the deployed log groups to services', () => {
  assert.deepEqual(service('/oxide/tee/oxide-tee-dev/router'), { name: 'oxide-tee-router', platform: 'aws_ecs' });
  assert.deepEqual(service('/oxide/tee/oxide-tee-dev/registrar'), { name: 'oxide-tee-registrar', platform: 'aws_ecs' });
  assert.deepEqual(service('/oxide/relayer/dev/main'), { name: 'oxide-relayer', platform: 'aws_ec2' });
  assert.deepEqual(service('/oxide/resolver/dev/op1/watcher'), { name: 'oxide-resolver-watcher', platform: 'aws_ec2' });
  assert.deepEqual(service('/aws/lambda/oxide-resolver-sk-0a1b2c-gateway'), { name: 'oxide-resolver-gateway', platform: 'aws_lambda' });
  assert.deepEqual(service('/aws/lambda/oxide-resolver-sk-0a1b2c-origin-authorizer'), { name: 'oxide-resolver-origin-authorizer', platform: 'aws_lambda' });
  assert.deepEqual(service('/aws/lambda/oxide-l1-observer-dev'), { name: 'oxide-l1-observer', platform: 'aws_lambda' });
  assert.deepEqual(service('/aws/apigateway/oxide-resolver-dev-op1'), { name: 'oxide-resolver-api', platform: undefined });
  assert.deepEqual(service('/aws/rds/instance/db/postgresql'), { name: '/aws/rds/instance/db/postgresql' });
});

test('log forwarder sends one OTLP request for each batch', async () => {
  const { requests, fetch } = recorder();
  const handler = createHandler({ url: 'http://collector:4318/v1/logs', fetch });
  const pino = JSON.stringify({ level: 25, time: 1, msg: 'synced' });
  await handler(event({
    messageType: 'DATA_MESSAGE',
    logGroup: '/oxide/relayer/dev/main',
    logStream: 'i-0abc',
    logEvents: [
      { id: '1', timestamp: 1700000000123, message: pino },
      { id: '2', timestamp: 1700000000124, message: 'plain text' },
      { id: '3', timestamp: 1700000000125, message: '{"level":"info"}' },
    ],
  }));

  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request!.url, 'http://collector:4318/v1/logs');
  assert.equal(request!.headers['content-type'], 'application/json');
  const [resourceLogs] = request!.body.resourceLogs;
  assert.deepEqual(resourceLogs.resource.attributes, [
    { key: 'service.name', value: { stringValue: 'oxide-relayer' } },
    { key: 'aws.log.group.names', value: { arrayValue: { values: [{ stringValue: '/oxide/relayer/dev/main' }] } } },
    { key: 'cloud.platform', value: { stringValue: 'aws_ec2' } },
  ]);
  const [first, second, third] = resourceLogs.scopeLogs[0].logRecords;
  assert.deepEqual(first, {
    timeUnixNano: '1700000000123000000',
    severityNumber: 7,
    severityText: 'VERBOSE',
    body: { stringValue: pino },
    attributes: [
      { key: 'aws.log.stream.names', value: { arrayValue: { values: [{ stringValue: 'i-0abc' }] } } },
      { key: 'log.record.uid', value: { stringValue: '1' } },
    ],
  });
  assert.equal(second.severityNumber, undefined);
  assert.deepEqual(second.body, { stringValue: 'plain text' });
  assert.equal(third.severityNumber, undefined);
});

test('log forwarder ignores control messages', async () => {
  const { requests, fetch } = recorder();
  await createHandler({ url: 'http://collector', fetch })(event({ messageType: 'CONTROL_MESSAGE', logEvents: [] }));
  assert.equal(requests.length, 0);
});

test('log forwarder skips Container Insights performance documents', async () => {
  const { requests, fetch } = recorder();
  const logGroup = '/aws/ecs/containerinsights/oxide-tee-dev-main-fleet/performance';
  const batch = { messageType: 'DATA_MESSAGE', logGroup, logStream: 's', logEvents: [{ id: '1', timestamp: 1, message: '{}' }] };
  await createHandler({ url: 'http://collector', fetch })(event(batch));
  assert.equal(requests.length, 0);
});

test('log forwarder throws when the collector rejects the batch', async () => {
  const { fetch } = recorder(503);
  const handler = createHandler({ url: 'http://collector', fetch });
  const batch = { messageType: 'DATA_MESSAGE', logGroup: 'g', logStream: 's', logEvents: [{ id: '1', timestamp: 1, message: 'm' }] };
  await assert.rejects(handler(event(batch)), /HTTP 503/);
});
