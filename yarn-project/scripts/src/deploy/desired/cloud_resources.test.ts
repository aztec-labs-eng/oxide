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

test('a process plans the environment Terraform root once, in its observation', async () => {
  const spec = DesiredEnvironmentSchema.parse(
    JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
  );
  const generation = runtimeGeneration(spec);
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
    secret: (ref: { name: string }) => Promise.resolve({ identity: { name: ref.name, version: 'v1' } }),
  } as unknown as DesiredContext;
  const artifacts = {
    bootstrap: {
      [`${generation ? 'generation/' : ''}resolver-gateway/function-name`]: 'gateway',
      [`${generation ? 'generation/' : ''}resolver-gateway/public-url`]: spec.manifest.resolverGatewayUrl,
      'otel/collector-endpoint': 'http://collector',
    },
    shared: { resolver: { id: 'artifacts/resolver', read: () => Promise.resolve('resolver@sha256:image') } },
  } as unknown as Parameters<typeof addEnvironmentCloud>[2]['artifacts'];
  const resources = new Resources();
  const { id } = await addEnvironmentCloud(resources, context, { artifacts, planDirectory: tmpdir() });
  expect(plans).toBe(0);
  const observation = await resources.byId.get(id)!.observe();
  expect(plans).toBe(1);
  expect(observation.complete).toBe(true);
});

test('the environment root receives the provisioned concurrency of the gateway', async () => {
  const fixture = DesiredEnvironmentSchema.parse(
    JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
  );
  const planVariables = async (spec: typeof fixture) => {
    const context = {
      spec,
      contracts: predictEnvironment(spec).contracts,
      secret: (ref: { name: string }) => Promise.resolve({ identity: { name: ref.name, version: 'v1' } }),
    } as unknown as DesiredContext;
    const artifacts = {
      bootstrap: {
        'generation/resolver-gateway/function-name': 'gateway',
        'generation/resolver-gateway/public-url': spec.manifest.resolverGatewayUrl,
      },
      shared: { resolver: { id: 'artifacts/resolver', read: () => Promise.resolve('resolver@sha256:image') } },
    } as unknown as Parameters<typeof addEnvironmentCloud>[2]['artifacts'];
    const resources = new Resources();
    const { id } = await addEnvironmentCloud(resources, context, { artifacts, planDirectory: tmpdir() });
    await resources.byId.get(id)!.observe();
    return variables;
  };

  expect(await planVariables(fixture)).toMatchObject({ ['gateway_provisioned_concurrency']: 0 });
  expect(
    await planVariables({ ...fixture, services: { ...fixture.services, gatewayProvisionedConcurrency: 3 } }),
  ).toMatchObject({ ['gateway_provisioned_concurrency']: 3 });
});

test('the environment root launches a gateway host only when the spec asks for one', async () => {
  const fixture = DesiredEnvironmentSchema.parse(
    JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
  );
  const plan = async (spec: typeof fixture) => {
    const context = {
      spec,
      contracts: predictEnvironment(spec).contracts,
      secret: (ref: { name: string }) => Promise.resolve({ identity: { name: ref.name, version: 'v1' } }),
    } as unknown as DesiredContext;
    const artifacts = {
      bootstrap: {
        'generation/resolver-gateway/function-name': 'gateway',
        'generation/resolver-gateway/public-url': spec.manifest.resolverGatewayUrl,
      },
      shared: { resolver: { id: 'artifacts/resolver', read: () => Promise.resolve('resolver@sha256:image') } },
    } as unknown as Parameters<typeof addEnvironmentCloud>[2]['artifacts'];
    const resources = new Resources();
    const { id } = await addEnvironmentCloud(resources, context, { artifacts, planDirectory: tmpdir() });
    await resources.byId.get(id)!.observe();
    return { variables, inputs: resources.byId.get(id)!.declaration.inputs as Record<string, unknown> };
  };

  const without = await plan(fixture);
  expect(without.variables).toMatchObject({ ['gateway_host_instance_type']: '' });
  expect(without.inputs).not.toHaveProperty('gatewayHostInstanceType');

  const withHost = await plan({
    ...fixture,
    services: { ...fixture.services, gatewayHost: { instanceType: 'c7i.2xlarge', proverThreads: 6 } },
  });
  expect(withHost.variables).toMatchObject({ ['gateway_host_instance_type']: 'c7i.2xlarge' });
  expect(withHost.inputs).toMatchObject({ gatewayHostInstanceType: 'c7i.2xlarge' });
});
