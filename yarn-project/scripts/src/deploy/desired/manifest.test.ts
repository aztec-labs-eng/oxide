import { expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

import type { Deployment } from '../../lib/deployment_env_manifest.js';
import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
import { assertGenerationIdentity } from './manifest.js';
import { DesiredEnvironmentSchema } from './spec.js';

const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(readFileSync(new URL('../../../../../deployments/staging.json', import.meta.url), 'utf8')),
);
const contracts = predictEnvironment(spec).contracts;
const context = { spec, contracts } as DesiredContext;
const entry = {
  environmentGeneration: 'fresh',
  ...Object.fromEntries(Object.entries(contracts).map(([name, contract]) => [name, contract.address])),
} as unknown as Deployment;

test('an existing generation retains its addresses across labels and address casing', () => {
  expect(() => assertGenerationIdentity(context, { deployments: [entry] })).not.toThrow();
  expect(() =>
    assertGenerationIdentity(context, {
      deployments: [{ ...entry, nameRegistry: entry.nameRegistry!.toUpperCase() }],
    }),
  ).not.toThrow();
});

test.each(Object.keys(contracts))('a published generation refuses a changed %s before application', name => {
  expect(() =>
    assertGenerationIdentity(context, {
      deployments: [{ ...entry, [name]: '0x0000000000000000000000000000000000000001' }],
    }),
  ).toThrow(`another ${name}`);
});

test('legacy entries and a different generation retain their own contract addresses', () => {
  const different = { ...entry, nameRegistry: '0x0000000000000000000000000000000000000001' };
  expect(() =>
    assertGenerationIdentity(context, {
      deployments: [
        { ...different, environmentGeneration: undefined },
        { ...different, environmentGeneration: 'older' },
      ],
    }),
  ).not.toThrow();
});
