import { expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from './cli.js';
import { DesiredEnvironmentSchema } from './spec.js';

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/staging.json');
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

test('unknown flags are rejected', async () => {
  await expect(run(['apply', ...base, '--force'])).rejects.toThrow();
  await expect(run(['apply', ...base, '--from', '01-l1'])).rejects.toThrow();
});

test('invalid deposit bounds are rejected in desired state before planning transactions', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.labels.v10.deposits.targetRelayerProfit = String(2n ** 128n);
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('uint128');
});

test('a profit above the sweep fee is accepted, since the subsidy bounds the profit by the fee', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.labels.v10.deposits.targetRelayerProfit = String(10n ** 18n);
  expect(() => DesiredEnvironmentSchema.parse(input)).not.toThrow();
});

test('the removed fee floor and overhead gas are refused', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.labels.v10.deposits.minFee = '250000000000000000';
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow();
  delete input.labels.v10.deposits.minFee;
  input.labels.v10.deposits.overheadGas = '0';
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow();
});

test('the minimum credited deposit is required and must fit in uint128', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  const deposits = () => {
    const label = DesiredEnvironmentSchema.parse(input).labels.v10;
    return label.mode === 'managed' ? label.deposits : undefined;
  };
  expect(deposits()?.minCreditedAmount).toBe('1000000000000000000');
  delete input.labels.v10.deposits.minCreditedAmount;
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow();
  input.labels.v10.deposits.minCreditedAmount = '5000000000000000000';
  expect(deposits()?.minCreditedAmount).toBe('5000000000000000000');
  input.labels.v10.deposits.minCreditedAmount = String(2n ** 128n);
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('uint128');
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

test('a reused resolver requires the spec to name its verifier', () => {
  const input = JSON.parse(readFileSync(fixture, 'utf8'));
  input.contracts.mode = 'mixed';
  input.runtimeGeneration = 'next-runtime';
  input.contracts.existing = { sipaResolver: { address: '0x' + '11'.repeat(20), codeHash: '0x' + '22'.repeat(32) } };
  delete input.contracts.resolverProofVerifier;
  expect(() => DesiredEnvironmentSchema.parse(input)).toThrow('must name that verifier');
  input.contracts.resolverProofVerifier = { address: '0x' + '33'.repeat(20) };
  expect(DesiredEnvironmentSchema.parse(input).contracts).toHaveProperty('resolverProofVerifier');
});
