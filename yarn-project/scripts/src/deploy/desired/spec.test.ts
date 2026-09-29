import { expect, test } from '@jest/globals';
import * as fs from 'node:fs';

import { DesiredEnvironmentSchema } from './spec.js';

const staging = JSON.parse(fs.readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')) as {
  labels: Record<string, { mode: string; relayer?: unknown }>;
};

test('a managed label parses with and without a relayer block', () => {
  const managed = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')!;
  expect(managed[1].relayer).toBeDefined();
  const withRelayer = DesiredEnvironmentSchema.parse(staging);
  expect(withRelayer.labels[managed[0]]).toHaveProperty('relayer');
  const { relayer: _relayer, ...label } = managed[1];
  const withoutRelayer = DesiredEnvironmentSchema.parse({
    ...staging,
    labels: { ...staging.labels, [managed[0]]: label },
  });
  expect(withoutRelayer.labels[managed[0]]).not.toHaveProperty('relayer');
});

test('the provisioned concurrency of the gateway fits in its reserved concurrency', () => {
  const fixture = staging as unknown as { services: { gatewayConcurrency: number } };
  const withProvisioned = (provisioned: number) =>
    DesiredEnvironmentSchema.safeParse({
      ...fixture,
      services: { ...fixture.services, gatewayProvisionedConcurrency: provisioned },
    });

  expect(withProvisioned(fixture.services.gatewayConcurrency).success).toBe(true);
  expect(withProvisioned(fixture.services.gatewayConcurrency + 1).success).toBe(false);
});

test('a relayer needs a signer unless submission is disabled', () => {
  const [name, label] = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')!;
  const { signer: _signer, ...relayer } = label.relayer as Record<string, unknown>;
  const withRelayer = (value: object) => ({
    ...staging,
    labels: { ...staging.labels, [name]: { ...label, relayer: value } },
  });
  expect(DesiredEnvironmentSchema.safeParse(withRelayer(relayer)).success).toBe(false);
  expect(DesiredEnvironmentSchema.safeParse(withRelayer({ ...relayer, disableSubmission: false })).success).toBe(false);
  expect(DesiredEnvironmentSchema.safeParse(withRelayer({ ...relayer, disableSubmission: true })).success).toBe(true);
});
