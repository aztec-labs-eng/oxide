import { expect, test } from '@jest/globals';
import * as fs from 'node:fs';

import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';
import { addLabelServices } from './services.js';
import { DesiredEnvironmentSchema } from './spec.js';

const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(fs.readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);
const OTEL_ENDPOINT = 'http://collector.oxide-otel-staging.internal:4318/v1/metrics';
const ADDRESS = '0x0000000000000000000000000000000000001234';
const secret = { source: 'secretsmanager', name: 'test' };

const serviceValues = async (bootstrap: Record<string, string>) => {
  const context = {
    spec,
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
      relayer: { signer: { key: secret }, modes: ['l1-operations'], allowUnprofitable: false },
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
  const values = (id: string | undefined) =>
    (resources.byId.get(id!)!.declaration.inputs as { values: Record<string, string> }).values;
  return { relayer: values(relayer), watcher: values(watcher) };
};

test('the relayer and the resolver watcher export metrics to the collector', async () => {
  const { relayer, watcher } = await serviceValues({ 'otel/collector-endpoint': OTEL_ENDPOINT });

  expect(relayer.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe(OTEL_ENDPOINT);
  expect(watcher).toMatchObject({
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: OTEL_ENDPOINT,
    OTEL_RESOURCE_ATTRIBUTES: `service.version=${spec.activeLabel}`,
  });
});

test('a missing collector endpoint does not block the service deployment', async () => {
  const { relayer, watcher } = await serviceValues({});

  expect(relayer).not.toHaveProperty('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT');
  expect(watcher).not.toHaveProperty('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT');
  expect(watcher).not.toHaveProperty('OTEL_RESOURCE_ATTRIBUTES');
});
