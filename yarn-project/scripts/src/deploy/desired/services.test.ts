import { expect, test } from '@jest/globals';
import * as fs from 'node:fs';

import { gatewayValues } from './cloud_resources.js';
import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';
import { addAccountService, addGatewayHostService, addLabelServices } from './services.js';
import { type DesiredEnvironment, DesiredEnvironmentSchema, runtimeEnvironmentName } from './spec.js';

const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(fs.readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);
const OTEL_ENDPOINT = 'http://collector.oxide-otel-staging.internal:4318/v1/metrics';
const ADDRESS = '0x0000000000000000000000000000000000001234';
const secret = { source: 'secretsmanager', name: 'test' };

const serviceValues = async (
  bootstrap: Record<string, string>,
  environment: DesiredEnvironment = spec,
  relayerConfig: object = { signer: { key: secret }, modes: ['l1-operations'], allowUnprofitable: false },
) => {
  const context = {
    spec: environment,
    contracts: predictEnvironment(spec).contracts,
    signer: () => Promise.resolve({ identity: {}, account: { address: ADDRESS } }),
    secret: () => Promise.resolve({ identity: {}, value: () => 'secret' }),
  } as unknown as DesiredContext;
  const label = {
    version: spec.activeLabel,
    predicted: { addresses: { portal: ADDRESS, operationExecutor: ADDRESS, depositSubsidy: ADDRESS } },
    l2: { broadcaster: { instance: { address: ADDRESS } } },
    config: {
      aztecNodeUrl: 'https://aztec.example',
      resolver: { key: secret, salt: '0x01' },
      relayer: relayerConfig,
    },
  } as unknown as ResolvedLabel;
  const read = () => Promise.resolve(null);
  const options = {
    artifacts: {
      bootstrap,
      versions: new Map([[spec.activeLabel, { ids: [], read }]]),
      shared: { resolver: { id: 'artifacts/resolver', read } },
    },
    environment: { id: 'environment/cloud', read },
    cloud: { id: 'labels/cloud', read },
    l2: { accounts: new Map([['resolver', { id: 'l2/resolver' }]]), ids: { broadcaster: 'l2/broadcaster' } },
    manifestId: 'manifest',
    fleetId: 'fleet',
  } as unknown as Parameters<typeof addLabelServices>[3];

  const resources = new Resources();
  const { relayer, watcher } = await addLabelServices(resources, context, label, options);
  const inputs = (id: string | undefined) =>
    resources.byId.get(id!)!.declaration.inputs as {
      values: Record<string, string>;
      secrets: Record<string, unknown>;
    };
  return { relayer: inputs(relayer).values, relayerSecrets: inputs(relayer).secrets, watcher: inputs(watcher).values };
};

test('the relayer and the resolver watcher declare the collector endpoint', async () => {
  const { relayer, watcher } = await serviceValues({ 'otel/collector-endpoint': OTEL_ENDPOINT });

  expect(relayer.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe(OTEL_ENDPOINT);
  expect(watcher.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe(OTEL_ENDPOINT);
});

test('the resolver watcher reports the environment name of its runtime generation', async () => {
  const { watcher } = await serviceValues({ 'otel/collector-endpoint': OTEL_ENDPOINT });

  expect(watcher.OTEL_RESOURCE_ATTRIBUTES).toBe(
    `deployment.environment.name=staging-fresh,service.version=${spec.activeLabel}`,
  );
});

test('a resolver watcher outside a runtime generation reports the deployment env name', async () => {
  const { watcher } = await serviceValues(
    { 'otel/collector-endpoint': OTEL_ENDPOINT },
    { ...spec, runtimeGeneration: '' },
  );

  expect(watcher.OTEL_RESOURCE_ATTRIBUTES).toBe(
    `deployment.environment.name=staging,service.version=${spec.activeLabel}`,
  );
});

test('the resolver watcher ships its container logs to the watcher log group, one stream for each label', async () => {
  const { watcher } = await serviceValues({});

  expect(watcher.OXIDE_HOST_LOG_GROUP).toBe('/oxide/staging/resolver-watcher');
  expect(watcher.OXIDE_HOST_LOG_STREAM).toBe(spec.activeLabel);
});

test('a missing collector endpoint does not block the service deployment', async () => {
  const { relayer, watcher } = await serviceValues({});

  expect(relayer).not.toHaveProperty('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT');
  expect(watcher).not.toHaveProperty('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT');
  expect(watcher).not.toHaveProperty('OTEL_RESOURCE_ATTRIBUTES');
});

test('the account service ships its container logs to the account log group, one stream for each runtime generation', async () => {
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
    signer: () => Promise.resolve({ identity: {}, account: { address: ADDRESS } }),
    secret: () => Promise.resolve({ identity: {}, value: () => 'secret' }),
  } as unknown as DesiredContext;
  const read = () => Promise.resolve(null);
  const artifacts = { shared: { account: { id: 'artifacts/account', read } } } as unknown as Parameters<
    typeof addAccountService
  >[2];
  const cloud = { id: 'environment/infrastructure', read } as unknown as Parameters<typeof addAccountService>[3];

  const resources = new Resources();
  const id = await addAccountService(resources, context, artifacts, cloud);
  const { values } = resources.byId.get(id)!.declaration.inputs as { values: Record<string, string> };

  expect(values.OXIDE_HOST_LOG_GROUP).toBe('/oxide/staging/account-service');
  expect(values.OXIDE_HOST_LOG_STREAM).toBe(runtimeEnvironmentName(spec));
});

test('a relayer with a signer submits and gets its key', async () => {
  const { relayer, relayerSecrets } = await serviceValues({});

  expect(relayer).not.toHaveProperty('DISABLE_SUBMISSION');
  expect(relayerSecrets).toHaveProperty('L1_PRIVATE_KEY');
});

test('a relayer with submission disabled and no signer gets no key', async () => {
  const { relayer, relayerSecrets } = await serviceValues({}, spec, {
    modes: ['l1-operations', 'fpc-funding'],
    allowUnprofitable: false,
    disableSubmission: true,
  });

  expect(relayer.DISABLE_SUBMISSION).toBe('true');
  expect(relayerSecrets).not.toHaveProperty('L1_PRIVATE_KEY');
  expect(relayerSecrets).toHaveProperty('READ_L1_RPC_URL');
});

const gatewayHost = async (environment: DesiredEnvironment) => {
  const context = {
    spec: environment,
    contracts: predictEnvironment(spec).contracts,
    secret: () => Promise.resolve({ identity: {}, value: () => 'secret' }),
  } as unknown as DesiredContext;
  const read = () => Promise.resolve(null);
  const artifacts = {
    bootstrap: { 'otel/collector-endpoint': OTEL_ENDPOINT },
    shared: { resolver: { id: 'artifacts/resolver', read } },
  } as unknown as Parameters<typeof addGatewayHostService>[2];
  const cloud = { id: 'environment/infrastructure', read } as unknown as Parameters<typeof addGatewayHostService>[3];
  const resources = new Resources();
  const id = await addGatewayHostService(resources, context, artifacts, cloud);
  return { context, inputs: id ? (resources.byId.get(id)!.declaration.inputs as Record<string, unknown>) : undefined };
};

test('an environment without a gateway host declares no gateway host service', async () => {
  expect((await gatewayHost(spec)).inputs).toBeUndefined();
});

test('the gateway host runs the Lambda gateway settings on a public port with its own thread count', async () => {
  const { context, inputs } = await gatewayHost({
    ...spec,
    services: { ...spec.services, gatewayHost: { instanceType: 'c7i.2xlarge', proverThreads: 6 } },
  });
  const values = inputs!.values as Record<string, string>;

  expect(values).toEqual({
    ...gatewayValues(context, { httpHost: '0.0.0.0', proverThreads: 6, otelEndpoint: OTEL_ENDPOINT }),
    OXIDE_HOST_LOG_GROUP: '/oxide/staging/resolver-gateway-host',
    OXIDE_HOST_LOG_STREAM: runtimeEnvironmentName(spec),
  });
  expect(values.OXIDE_RESOLVER_MODE).toBe('gateway');
  expect(values.OXIDE_RESOLVER_PROXY_KIND).toBe('cloudfront');
  expect(Object.keys(inputs!.secrets as object).sort()).toEqual([
    'OXIDE_RESOLVER_DB_URL',
    'OXIDE_RESOLVER_L1_RPC_URL',
    'OXIDE_RESOLVER_PRIVATE_KEY',
    'OXIDE_RESOLVER_REDIS_URL',
  ]);
  expect(inputs!.port).toBe(8081);
});
