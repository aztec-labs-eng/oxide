import { expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

import type { Deployment } from '../../lib/deployment_env_manifest.js';
import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
import { assertGenerationIdentity, assertLabelIdentities } from './manifest.js';
import type { ResolvedLabel } from './resolve.js';
import { DesiredEnvironmentSchema } from './spec.js';

const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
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

const TOKEN = '0x00000000000000000000000000000000000000aa';
const OTHER_TOKEN = '0x00000000000000000000000000000000000000bb';
const published = {
  label: 'v13',
  token: TOKEN,
  portal: '0x0000000000000000000000000000000000000001',
  l2Token: '0x02',
  l2Broadcaster: '0x03',
  fpcBeneficiary: '0x04',
  rollupVersion: '1',
} as unknown as Deployment;
const label = {
  inputs: { token: TOKEN.toUpperCase().replace('0X', '0x'), fpcBeneficiary: '0x04' },
  predicted: { addresses: { portal: published.portal } },
  l2: { token: { instance: { address: '0x02' } }, broadcaster: { instance: { address: '0x03' } } },
  config: { rollupVersion: '1' },
} as unknown as ResolvedLabel;

test("a label's identity is checked against its own token's entry", () => {
  const other = { ...published, token: OTHER_TOKEN, portal: '0x0000000000000000000000000000000000000002' };
  expect(() =>
    assertLabelIdentities({ schemaVersion: '4', deployments: [other, published] }, new Map([['v13', label]])),
  ).not.toThrow();
});

test('a label refuses a changed token', () => {
  const other = { ...published, token: OTHER_TOKEN };
  expect(() => assertLabelIdentities({ schemaVersion: '4', deployments: [other] }, new Map([['v13', label]]))).toThrow(
    `Label v13 already publishes token ${OTHER_TOKEN}`,
  );
});
