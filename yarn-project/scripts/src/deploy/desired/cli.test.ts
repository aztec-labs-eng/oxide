import { expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from './cli.js';
import { DesiredEnvironmentSchema } from './spec.js';

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../deployments/staging.json');
const base = ['--env', 'staging', '--file', fixture];

test('applying without a saved plan fails before constructing cloud or chain clients', async () => {
  await expect(run(['apply', ...base])).rejects.toThrow('requires --plan');
});

test('plan-only cannot silently turn a mutation into an unchecked operation', async () => {
  await expect(run(['plan', ...base, '--out', '/tmp/unused-plan.json', '--plan-only'])).rejects.toThrow(
    'only valid for adopt-environment',
  );
});

test('adoption refuses graph selection and planning overrides', async () => {
  await expect(run(['adopt-environment', ...base, '--target', 'labels/v10'])).rejects.toThrow('does not accept');
});

test('old step and force flags are rejected', async () => {
  await expect(run(['apply', ...base, '--force'])).rejects.toThrow();
  await expect(run(['apply', ...base, '--from', '01-l1'])).rejects.toThrow();
});

test('a wallet checkout, a wallet profile and a frontend command are rejected', async () => {
  await expect(
    run(['plan', ...base, '--out', '/tmp/unused-plan.json', '--frontend-checkout', '/wallet']),
  ).rejects.toThrow('frontend-checkout');
  await expect(run(['plan', ...base, '--out', '/tmp/unused-plan.json', '--frontend-profile', 'zk'])).rejects.toThrow(
    'frontend-profile',
  );
  await expect(run(['frontend', ...base, '--plan', '/tmp/unused-plan.json'])).rejects.toThrow('Unknown desired');
});

test('the desired file declares no wallet block and no wallet-held signing key', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  expect(() => DesiredEnvironmentSchema.parse({ ...input, zkMoney: { target: 'canonical-staging' } })).toThrow(
    'zkMoney',
  );
  expect(() =>
    DesiredEnvironmentSchema.parse({
      ...input,
      registrationOwner: {
        kind: 'kms',
        address: input.registrationOwner.address,
        keyArn: 'arn:x',
        region: 'eu-west-2',
      },
    }),
  ).toThrow('kind');
  expect(DesiredEnvironmentSchema.parse(input).registrationOwner).toEqual({
    kind: 'external',
    address: input.registrationOwner.address,
  });
});

test('invalid deposit bounds are rejected in desired state before planning transactions', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.labels.v10.deposits.approximateMinProfit = String(2n ** 128n);
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('uint128');
  input.labels.v10.deposits.approximateMinProfit = String(BigInt(input.labels.v10.deposits.minFee) + 1n);
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('fee floor');
});

test('adoption-only plans cannot create a managed environment', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.labels.v10 = { mode: 'external', snapshot: 'old.json', snapshotSha256: 'a'.repeat(64) };
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('Adoption-only');
});

test('mixed contracts require runtime isolation without forcing a registry replacement', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.contracts.mode = 'mixed';
  input.contracts.existing = { nameRegistry: { address: '0x' + '11'.repeat(20), codeHash: '0x' + '22'.repeat(32) } };
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('runtime isolation');
  input.runtimeGeneration = 'next-runtime';
  expect(DesiredEnvironmentSchema.parse(input).runtimeGeneration).toBe('next-runtime');
});
