import { expect, jest, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
import { DesiredEnvironmentSchema, runtimeGeneration } from './spec.js';

let plans = 0;
let variables: Record<string, unknown> | undefined;
jest.unstable_mockModule('./terraform.js', () => ({
  TerraformPlanSchema: { parse: (value: unknown) => value },
  applyTerraformPlan: () => Promise.resolve(),
  oxideTerraformTarget: () => ({}),
  terraformState: () => Promise.resolve({ pin: null, addresses: [], outputs: {}, ids: {} }),
  saveTerraformPlan: (
    _target: unknown,
    _root: unknown,
    _directory: unknown,
    _key: unknown,
    input: typeof variables,
  ) => {
    plans++;
    variables = input;
    return Promise.resolve({ changes: [], priorManagedDigest: 'managed' });
  },
}));
jest.unstable_mockModule('@aws-sdk/client-ec2', () => ({
  DescribeInstancesCommand: class {},
  EC2Client: class {
    send = () => Promise.resolve({ Reservations: [] });
    destroy = () => {};
  },
}));
jest.unstable_mockModule('@aws-sdk/client-lambda', () => ({
  GetFunctionCommand: class {},
  LambdaClient: class {
    send = () => Promise.reject(Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' }));
    destroy = () => {};
  },
}));
const { addEnvironmentCloud } = await import('./cloud_resources.js');
const { Resources } = await import('./resources.js');

const fixture = DesiredEnvironmentSchema.parse(
  JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);

/** The bootstrap handles of the fixture gateway. The throttle admits 0.5/s × 8 s + 4 = 8 resolves. */
const gatewayHandles = (spec: typeof fixture, throttle = { rate: '0.5', burst: '4' }) => {
  const prefix = runtimeGeneration(spec) ? 'generation/' : '';
  return {
    [`${prefix}resolver-gateway/function-name`]: 'gateway',
    [`${prefix}resolver-gateway/public-url`]: spec.manifest.resolverGatewayUrl,
    [`${prefix}resolver-gateway/throttle-rate`]: throttle.rate,
    [`${prefix}resolver-gateway/throttle-burst`]: throttle.burst,
  };
};

const addCloud = (spec: typeof fixture, bootstrap: Record<string, string>) => {
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
    secret: (ref: { name: string }) => Promise.resolve({ identity: { name: ref.name, version: 'v1' } }),
  } as unknown as DesiredContext;
  const artifacts = {
    bootstrap,
    shared: { resolver: { id: 'artifacts/resolver', read: () => Promise.resolve('resolver@sha256:image') } },
  } as unknown as Parameters<typeof addEnvironmentCloud>[2]['artifacts'];
  const resources = new Resources();
  return addEnvironmentCloud(resources, context, { artifacts, planDirectory: tmpdir() }).then(({ id }) => ({
    resources,
    id,
  }));
};

test('a process plans the environment Terraform root once, in its observation', async () => {
  const { resources, id } = await addCloud(fixture, {
    ...gatewayHandles(fixture),
    'otel/collector-endpoint': 'http://collector',
  });
  expect(plans).toBe(0);
  const observation = await resources.byId.get(id)!.observe();
  expect(plans).toBe(1);
  expect(observation.complete).toBe(true);
});

test('the environment root receives the provisioned concurrency of the gateway', async () => {
  const planVariables = async (spec: typeof fixture) => {
    const { resources, id } = await addCloud(spec, gatewayHandles(spec));
    await resources.byId.get(id)!.observe();
    return variables;
  };

  expect(await planVariables(fixture)).toMatchObject({ ['gateway_provisioned_concurrency']: 0 });
  expect(
    await planVariables({ ...fixture, services: { ...fixture.services, gatewayProvisionedConcurrency: 3 } }),
  ).toMatchObject({ ['gateway_provisioned_concurrency']: 3 });
});

test('the deploy stops when the gateway throttle admits more resolves than the gateway concurrency', async () => {
  await expect(addCloud(fixture, gatewayHandles(fixture, { rate: '0.5', burst: '5' }))).rejects.toThrow(
    'admits 9 concurrent resolves',
  );
  await expect(
    addCloud(
      { ...fixture, services: { ...fixture.services, gatewayConcurrency: 9 } },
      gatewayHandles(fixture, { rate: '0.5', burst: '5' }),
    ),
  ).resolves.toBeDefined();
});

test('the deploy stops when the bootstrap publishes no gateway throttle', async () => {
  const { [`generation/resolver-gateway/throttle-rate`]: _rate, ...handles } = gatewayHandles(fixture);
  await expect(addCloud(fixture, handles)).rejects.toThrow(
    "Bootstrap handle 'generation/resolver-gateway/throttle-rate'",
  );
});
