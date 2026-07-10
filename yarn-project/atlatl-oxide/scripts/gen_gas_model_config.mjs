#!/usr/bin/env node
// Regenerates the atlatl-oxide TS mirror of the folded on-chain gas model:
//   config/oxide_subsidy_gas_model.json -> src/oxide_subsidy_gas_model.ts
// Run after `l1-contracts/bootstrap.sh gas-model` or `node scripts/gen_gas_model_config.mjs`.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const CONFIG = join(resolve(PKG, '../..'), 'l1-contracts/config');

writeGasModelConfig(join(CONFIG, 'oxide_subsidy_gas_model.json'), join(PKG, 'src/oxide_subsidy_gas_model.ts'));

/** Rewrite `tsPath`'s `export const` lines from `jsonPath`, keeping its header (comments + any pragma). */
function writeGasModelConfig(jsonPath, tsPath) {
  const model = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const existing = readFileSync(tsPath, 'utf8');
  const headerEnd = existing.search(/^export const /m);
  if (headerEnd === -1) {
    throw new Error(`${tsPath}: no 'export const' line to anchor the preserved header`);
  }
  const exports = Object.entries(model)
    .map(([key, value]) => `export const ${key} = ${value}n;`)
    .join('\n');
  writeFileSync(tsPath, existing.slice(0, headerEnd) + exports + '\n');
  console.log(`wrote ${tsPath} (${Object.keys(model).length} consts)`);
}
