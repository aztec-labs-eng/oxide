import { describe, expect, test } from '@jest/globals';
import * as fs from 'node:fs';

import {
  DesiredEnvironmentSchema,
  ExistingContractSchema,
  ExistingTupleContractSchema,
  type ManagedLabel,
  primaryToken,
} from './spec.js';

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

describe('the tokens of a label', () => {
  const [name, managed] = Object.entries(staging.labels).find(([, label]) => label.mode === 'managed')! as unknown as [
    string,
    { tokens: Record<string, { token: { address: string } }> },
  ];
  const l1 = (staging as unknown as { l1: { token: { address: string } } }).l1;
  const [, dai] = Object.entries(managed.tokens)[0];
  const other = { ...dai, token: { address: `0x${'ab'.repeat(20)}` } };
  const withTokens = (tokens: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    DesiredEnvironmentSchema.safeParse({
      ...staging,
      labels: { ...staging.labels, [name]: { ...managed, ...rest, tokens } },
    });

  test('a label names its primary token: its only token, or the environment token among several', () => {
    const one = withTokens({ ado: other });
    expect(one.success).toBe(true);
    expect(primaryToken(one.data!, one.data!.labels[name] as ManagedLabel)[0]).toBe('ado');
    const two = withTokens({ susds: other, dai });
    expect(two.success).toBe(true);
    expect(primaryToken(two.data!, two.data!.labels[name] as ManagedLabel)[0]).toBe('dai');
    expect(two.data!.labels[name]).not.toHaveProperty('caps');
  });

  test('a label needs at least one token, each with its own address', () => {
    expect(withTokens({}).success).toBe(false);
    expect(withTokens({ dai, again: dai }).success).toBe(false);
    expect(
      withTokens({ dai, upper: { ...dai, token: { address: l1.token.address.toUpperCase().replace('0X', '0x') } } })
        .success,
    ).toBe(false);
  });

  test('a label with several tokens names the environment token and takes no existing contracts', () => {
    expect(withTokens({ a: other, b: { ...dai, token: { address: `0x${'cd'.repeat(20)}` } } }).success).toBe(false);
    const existing = { portal: { address: `0x${'12'.repeat(20)}`, codeHash: `0x${'34'.repeat(32)}` } };
    expect(withTokens({ dai, other }, { existing }).success).toBe(false);
    expect(withTokens({ dai, other }, { bindingWrites: ['proverSubsidy.setSubsidy'] }).success).toBe(false);
    expect(withTokens({ dai }, { existing }).success).toBe(true);
  });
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
