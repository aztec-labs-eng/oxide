import { MAINNET_DEPOSIT_TOKENS } from '@oxide/l1-contracts';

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

const fixture = DesiredEnvironmentSchema.parse(
  JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);

/** Plans the environment root of `spec` and returns the variables that the plan received. */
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

test('the environment root receives the provisioned concurrency of the gateway', async () => {
  expect(await planVariables(fixture)).toMatchObject({ ['gateway_provisioned_concurrency']: 0 });
  expect(
    await planVariables({ ...fixture, services: { ...fixture.services, gatewayProvisionedConcurrency: 3 } }),
  ).toMatchObject({ ['gateway_provisioned_concurrency']: 3 });
});

test('the gateway receives the deposit tokens of its chain', async () => {
  const depositTokens = async (spec: typeof fixture) =>
    ((await planVariables(spec)) as { ['gateway_environment']: Record<string, string> })['gateway_environment']
      .OXIDE_RESOLVER_DEPOSIT_TOKENS;

  expect(await depositTokens(fixture)).toBe(fixture.l1.token.address);
  expect(await depositTokens({ ...fixture, l1: { ...fixture.l1, chainId: '1' } })).toBe(
    MAINNET_DEPOSIT_TOKENS.join(','),
  );
});
