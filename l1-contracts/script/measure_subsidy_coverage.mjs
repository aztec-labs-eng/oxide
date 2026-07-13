#!/usr/bin/env node
// Runs the end-to-end subsidy-coverage suite (Pool + OxidePortal + WithdrawalSubsidyManager driven
// together on a real subsidized batch) and records, per run, the subsidy the recipient actually received
// against the cost of the gas the transaction actually burned.
//
// Each run emits a line
//   RESULT <name> <n> <subsidyGas> <bestActualGas> <worstActualGas>
// (`n` = batch size; the rest gas). This script parses them and writes, per run:
//
//   {
//     "subsidyGas": <gas>,          // subsidy repriced back to gas: the manager's static model estimate
//     "bestActualGas": <gas>,       // cheapest end of the band (shallow path, zero-favorable value bytes)
//     "bestOveragePct": <signed %>, // (subsidyGas - bestActualGas) * 100 / bestActualGas (max coverage)
//     "worstActualGas": <gas>,      // dearest end of the band (deep path, all-nonzero value bytes)
//     "worstOveragePct": <signed %>,// (subsidyGas - worstActualGas) * 100 / worstActualGas (min coverage; may be negative)
//     "worstShortfallGas": <gas>,   // worstActualGas - subsidyGas: gas the fixed profit must cover (break-even floor)
//     "worstShortfallUsd": <$>,     // that shortfall in dollars at the `pricing` assumptions (per batch)
//     "worstShortfallUsdPerOp": <$>,// per-op break-even fixed profit (worstShortfallUsd / n)
//     "bestSurplusGas": <gas>,      // subsidyGas - bestActualGas: extra the subsidy pays at the cheap end (upside)
//     "bestSurplusUsd": <$>,        // that surplus in dollars
//     "worstActualUsd": <$>         // worst-case batch gas cost in dollars (scale reference)
//   }
//
// A top-level "pricing" block records the dollar assumptions (gasPriceGwei, ethUsd, usdPerToken, usdPerGas);
// only the `*Usd` fields depend on it, every gas figure is price-invariant. Every row is a cold, fresh-epoch
// tx, so the bands are comparable. The single-op rows (`processor/withdraw`, `prover/withdraw`) vary path depth
// (5 shallow vs 17 deep), the calldata byte profile (the EVM charges 4 gas per zero byte, 16 per nonzero), and
// reward-recipient balance. The near-cap `max/*/N=…` rows measure one batch at its natural depth (a many-op
// batch cannot use a shallow tree), so their band spans calldata bytes only. `bestOveragePct` is the most the
// subsidy over-covers (cheap end); `worstOveragePct` is the least (dear
// end) and can be negative — the static model targets a mid-band profile, so the subsidy alone need not cover
// the deepest all-nonzero batch. The relayer's net margin is `fixedProfit + (subsidyGas - actualGas)`, so a
// fixed profit set above `worstShortfall` keeps the relayer whole across the whole band.
//
//   node script/measure_subsidy_coverage.mjs [outFile]   # default: out/subsidy_coverage.json
//
// Run from anywhere; the script locates the l1-contracts root from its own path.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const L1_CONTRACTS = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_FILE = resolve(
  process.argv[2] ?? join(L1_CONTRACTS, 'out', 'subsidy_coverage.json'),
);
const CONTRACT = 'WithdrawalSubsidyManagerGasCompositionTest';

// Dollar-column assumptions. These only scale the `*Usd` fields; every gas figure is price-invariant. Gas is
// ETH-denominated (`gasPriceGwei`), converted to the fee token at `ethUsd` per ETH; the token is a USD
// stablecoin (`usdPerToken`), so the implied token/ETH rate is `ethUsd / usdPerToken` (matching the deploy
// stub's 3000). Edit these to reprice the report for a different chain / market.
const PRICING = {
  gasPriceGwei: 0.5,
  ethUsd: 2000,
  usdPerToken: 1,
};
const USD_PER_GAS = PRICING.gasPriceGwei * 1e-9 * PRICING.ethUsd;
const gasToUsd = (gas) => gas * USD_PER_GAS;

// The near-gas-cap `test_Coverage_MaxBatch_*` rows skip themselves unless `RUN_MAX_BATCH_COVERAGE` is set —
// their `-vvv` traces peak several GiB and OOM the CI runner. Coverage runs at `-vv` (no trace recording), so
// enabling them here is cheap; a plain `forge test -vvv` leaves them skipped.
const stdout = execFileSync(
  'forge',
  ['test', '--match-contract', CONTRACT, '-vv'],
  {
    cwd: L1_CONTRACTS,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, RUN_MAX_BATCH_COVERAGE: '1' },
  },
);

// Signed percentage of (a - b) / b to two decimals, via integer math then scaled back to a float.
const pct = (a, b) => (b === 0n ? null : Number(((a - b) * 10000n) / b) / 100);
const usd = (gas) => Math.round(gasToUsd(gas) * 1e6) / 1e6; // dollars to 6 dp (sub-cent at low gas prices)

const results = {};
for (const line of stdout.split('\n')) {
  // RESULT <name> <n> <subsidyGas> <bestActualGas> <worstActualGas>: the static subsidy quote against the
  // cheapest (warm, shallow path, zero-favorable bytes) and dearest (cold, deep path, all-nonzero bytes) end
  // of the realistic actual-cost band for the same op.
  const m = line.match(/RESULT\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
  if (!m) continue;
  const [, name, n, subsidyGas, bestActualGas, worstActualGas] = m;
  const sub = BigInt(subsidyGas);
  const nOps = Number(n);
  // Worst-case shortfall: gas the subsidy fails to cover at the dear end of the band. Positive means the fixed
  // profit must absorb it to keep the relayer whole; negative means the subsidy still covers. Best-case surplus
  // is the extra the subsidy pays at the cheap end — the relayer's typical upside.
  const worstShortfallGas = Number(worstActualGas) - Number(subsidyGas);
  const bestSurplusGas = Number(subsidyGas) - Number(bestActualGas);
  results[name] = {
    subsidyGas: Number(subsidyGas),
    bestActualGas: Number(bestActualGas),
    bestOveragePct: pct(sub, BigInt(bestActualGas)),
    worstActualGas: Number(worstActualGas),
    worstOveragePct: pct(sub, BigInt(worstActualGas)),
    // Decision inputs: worst-case shortfall the fixed profit must clear (the break-even floor), per batch and
    // per op, plus its dollar value; and the best-case surplus (upside).
    worstShortfallGas,
    worstShortfallUsd: usd(worstShortfallGas),
    worstShortfallUsdPerOp: usd(worstShortfallGas / nOps),
    bestSurplusGas,
    bestSurplusUsd: usd(bestSurplusGas),
    worstActualUsd: usd(Number(worstActualGas)),
  };
}

if (Object.keys(results).length === 0) {
  console.error(
    `No RESULT lines found for ${CONTRACT}. Full forge output:\n${stdout}`,
  );
  process.exit(1);
}

const output = { pricing: { ...PRICING, usdPerGas: USD_PER_GAS }, results };
mkdirSync(dirname(OUT_FILE), { recursive: true });
writeFileSync(OUT_FILE, JSON.stringify(output, null, 2) + '\n');

const sign = (p) => (p === null ? 'n/a' : `${p >= 0 ? '+' : ''}${p}%`);
for (const [name, r] of Object.entries(results)) {
  // overage band best..worst, plus the worst-case shortfall per op the fixed profit must clear.
  console.log(
    `overage(best/worst) ${sign(r.bestOveragePct)}/${sign(r.worstOveragePct)}` +
      `\tworst $/op ${r.worstShortfallUsdPerOp}\t${name}`,
  );
}
console.log(`wrote ${OUT_FILE} (${Object.keys(results).length} runs)`);
