import { readFileSync } from 'node:fs';
import { path, fail } from './build.mjs';

const source = readFileSync(path('noir-projects/oxide_lib/src/constants.nr'), 'utf8');
const definitions = new Map([...source.matchAll(/^pub global (\w+): (u8|u32|u128|Field) = ([^;]+);/gm)]
  .map(([, name, type, value]) => [name, { type, value: value.trim() }]));

function value(name) {
  const item = definitions.get(name);
  if (!item) fail(`Missing Noir constant ${name}`);
  if (name === 'FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT') {
    if (item.value !== 'MAX_FROZEN_NOTES_PER_REFUND + 8') fail(`${name} expression changed`);
    return (numeric('MAX_FROZEN_NOTES_PER_REFUND') + 8n).toString();
  }
  if (!/^(0x[0-9a-fA-F]+|[0-9_]+)$/.test(item.value)) fail(`Unsupported expression for ${name}: ${item.value}`);
  const number = numeric(name);
  return item.type === 'u128' ? `0x${number.toString(16)}` : number.toString();
}
function numeric(name) {
  const literal = definitions.get(name)?.value.replaceAll('_', '');
  if (!literal || !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(literal)) fail(`Unsupported Noir literal for ${name}`);
  return BigInt(literal);
}
if (definitions.get('PORTAL_CONSTANT_SECRET_HASH')?.value !== 'compute_secret_hash([PORTAL_CONSTANT_SECRET])' || numeric('PORTAL_CONSTANT_SECRET') !== 0n) {
  fail('PORTAL_CONSTANT_SECRET changed; recompute its Poseidon hash before building L1');
}
// Aztec 5.2.0 compute_secret_hash([0]); changing the source constant requires a new checked derivation.
const secretHash = '0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250';
const names = [
  'TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED', 'TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND',
  'TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND', 'TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND',
  'TX_AMOUNT_CAP', 'MAX_FROZEN_NOTES_PER_REFUND', 'FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT',
  'FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT', 'UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT',
  'K1_N_HI', 'K1_N_LO', 'K1_P_HI', 'K1_P_LO',
];
const lines = [
  '// SPDX-License-Identifier: Apache-2.0',
  'pragma solidity >=0.8.27;',
  '',
  '// GENERATED from noir-projects/oxide_lib/src/constants.nr by yarn-project/oxide-lib/scripts/gen_constants.mjs.',
  '// Do not edit by hand. Only the constants the Solidity sources reference are mirrored here.',
  'library OxideConstants {',
];
for (const name of names) {
  if (name === 'TX_AMOUNT_CAP') lines.push(`  bytes32 internal constant PORTAL_CONSTANT_SECRET_HASH = bytes32(${secretHash});`);
  const solidityType = definitions.get(name).type.replace(/^u/, 'uint');
  lines.push(`  ${solidityType} internal constant ${name} = ${value(name)};`);
}
lines.push('}', '');
export const generatedConstants = lines.join('\n');
