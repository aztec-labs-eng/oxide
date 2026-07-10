#!/usr/bin/env node
// Runs the three Oxide gas-model measurement tests and extracts each one's `GASJSON <key> <value>`
// lines into its own JSON config. The measurement is a single pipeline shared in test/GasModelBase.t.sol;
// each test reports a disjoint slice, so the three JSONs are consistent views of one measurement:
//
//   test/core/OxidePortal.gas.t.sol                          -> oxide_portal_gas_model.json
//     per-selector Portal operation gas + calldata, path/frozen-note/zero-balance premiums, tip release
//     (+ prover cold-escrow premium), and real bb Honk verifier gas.
//   test/periphery/Pool.gas.t.sol                          -> pool_gas_model.json
//     Pool per-batch base + per-item loop overhead (per rail x strict/skip) + batch calldata framing.
//   test/periphery/OxideExitFixedProfitSubsidyManager.gas.t.sol -> fixed_profit_gas_model.json
//     the subsidy manager's own quote base + per-item, subsidy release, and refund-branch quote deltas.
//
//   node script/measure_gas_models.mjs [outDir]   # default outDir: generated/
//
// These are the raw slices; `fold_gas_model.mjs` turns them into the committed simplified config.
// Run from anywhere; the script locates the l1-contracts root from its own path.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const L1_CONTRACTS = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = resolve(process.argv[2] ?? join(L1_CONTRACTS, 'generated'));

const TARGETS = [
  { matchPath: 'test/core/OxidePortal.gas.t.sol', matchTest: 'test_MeasureOxidePortalGasModel', out: 'oxide_portal_gas_model.json' },
  { matchPath: 'test/periphery/Pool.gas.t.sol', matchTest: 'test_MeasurePoolGasModel', out: 'pool_gas_model.json' },
  {
    matchPath: 'test/periphery/OxideExitFixedProfitSubsidyManager.gas.t.sol',
    matchTest: 'test_MeasureSubsidyManagerGasModel',
    out: 'fixed_profit_gas_model.json',
  },
];

mkdirSync(OUT_DIR, { recursive: true });

for (const { matchPath, matchTest, out } of TARGETS) {
  const stdout = execFileSync('forge', ['test', '--match-path', matchPath, '--match-test', matchTest, '-vv'], {
    cwd: L1_CONTRACTS,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  const model = {};
  for (const line of stdout.split('\n')) {
    const m = line.match(/GASJSON\s+(\w+)\s+(\d+)/);
    if (m) model[m[1]] = Number(m[2]);
  }

  if (Object.keys(model).length === 0) {
    console.error(`No GASJSON lines found for ${matchTest}. Full forge output:\n${stdout}`);
    process.exit(1);
  }

  const outPath = join(OUT_DIR, out);
  writeFileSync(outPath, JSON.stringify(model, null, 2) + '\n');
  console.log(`wrote ${outPath} (${Object.keys(model).length} fields)`);
}
