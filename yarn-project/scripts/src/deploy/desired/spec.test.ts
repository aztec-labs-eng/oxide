import { expect, test } from '@jest/globals';
import * as fs from 'node:fs';

import { DesiredEnvironmentSchema, ExistingContractSchema, ExistingTupleContractSchema } from './spec.js';

const staging = JSON.parse(fs.readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')) as {
  labels: Record<string, { mode: string; rollupVersion?: string; relayer?: unknown }>;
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

test('only an existing tuple node accepts checks', () => {
  const contract = { address: `0x${'12'.repeat(20)}`, codeHash: `0x${'34'.repeat(32)}` };
  const checks = { PORTAL: `0x${'56'.repeat(20)}`, DEPOSIT_FEE: '1' };
  expect(ExistingTupleContractSchema.parse({ ...contract, checks }).checks).toEqual(checks);
  expect(ExistingTupleContractSchema.safeParse(contract).success).toBe(true);
  expect(ExistingContractSchema.safeParse(contract).success).toBe(true);
  // An environment contract does not read checks, so the schema refuses them instead of ignoring them.
  expect(ExistingContractSchema.safeParse({ ...contract, checks }).success).toBe(false);
});

test('managed labels reject different rollup versions at the second label', () => {
  const [name, label] = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')!;
  const secondName = 'next-version';
  const result = DesiredEnvironmentSchema.safeParse({
    ...staging,
    labels: {
      [name]: label,
      [secondName]: { ...label, rollupVersion: String(BigInt(label.rollupVersion!) + 1n) },
    },
  });

  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues).toEqual([
      expect.objectContaining({ code: 'custom', path: ['labels', secondName, 'rollupVersion'] }),
    ]);
  }
});

test('managed labels can share one rollup version', () => {
  const [name, label] = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')!;
  const result = DesiredEnvironmentSchema.safeParse({
    ...staging,
    labels: { [name]: label, 'another-token': { ...label } },
  });

  expect(result.success).toBe(true);
});

test('historical external labels can coexist with a managed rollup version', () => {
  const [name, label] = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')!;
  const [historicalName, historicalLabel] = Object.entries(staging.labels).find(
    ([, label]) => label.mode === 'external',
  )!;
  const result = DesiredEnvironmentSchema.safeParse({
    ...staging,
    labels: { [historicalName]: historicalLabel, [name]: label },
  });

  expect(result.success).toBe(true);
});
