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
