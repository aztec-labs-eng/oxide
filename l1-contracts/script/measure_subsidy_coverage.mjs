#!/usr/bin/env node
// Runs the end-to-end subsidy-coverage suite (Pool + OxidePortal + OxideExitFixedProfitSubsidyManager driven
// together on a real subsidized batch) and records, per run, the subsidy the recipient actually received
// against the cost of the gas the transaction actually burned.
//
// Each run emits a line
//   RESULT <name> <n> <actualGas> <subsidyGas> <subsidyExecGas> <execGas> <calldataBytes> <bestActualGas> <worstActualGas>
// (`n` = batch size; the rest gas / bytes). This script parses them and writes, per run:
//
//   {
//     "actualGas": <gas>,           // 21000 + measured EIP-2028 calldata + execution (gas the fixtures burned)
//     "subsidyGas": <gas>,          // subsidy repriced back to gas: the manager's model estimate
//     "overagePct": <signed %>,     // (subsidyGas - actualGas) * 100 / actualGas
//     "bestActualGas": <gas>,       // same layout, all value bytes zero-favorable (cheapest realistic calldata)
//     "bestOveragePct": <signed %>, // (subsidyGas - bestActualGas) * 100 / bestActualGas (max coverage)
//     "worstActualGas": <gas>,      // same layout, all value bytes nonzero (most expensive calldata)
//     "worstOveragePct": <signed %>,// (subsidyGas - worstActualGas) * 100 / worstActualGas (min subsidy coverage; may be negative)
//     "worstShortfallGas": <gas>,   // worstActualGas - subsidyGas: gas the fixed profit must cover (break-even floor)
//     "worstShortfallUsd": <$>,     // that shortfall in dollars at the `pricing` assumptions (per batch)
//     "worstShortfallUsdPerOp": <$>,// per-op break-even fixed profit (worstShortfallUsd / n)
//     "bestSurplusGas": <gas>,      // subsidyGas - bestActualGas: extra the subsidy pays on cheapest calldata (upside)
//     "bestSurplusUsd": <$>,        // that surplus in dollars
//     "worstActualUsd": <$>,        // worst-case batch gas cost in dollars (scale reference)
//     "subsidyExecGas": <gas>,      // subsidyGas minus model calldata and the 21k intrinsic (model's pure exec estimate)
//     "executionOveragePct": <signed %>,      // (subsidyExecGas - execGas) * 100 / execGas
//     "delta": <gas>,               // subsidyExecGas - execGas (execution-only model over/under-estimate)
//     "execGas": <gas>,             // measured execution (excludes the 21k intrinsic and calldata)
//     "calldataBytes": <bytes>      // actual tx calldata size
//   }
//
// A top-level "pricing" block records the dollar assumptions (gasPriceGwei, ethUsd, usdPerToken, usdPerGas);
// only the `*Usd` fields depend on it, every gas figure is price-invariant. The overage bookends fold in the
// calldata-pricing difference (the EVM charges 4 gas per zero byte, 16 per nonzero; the model prices a
// realistic byte profile between the two): `bestOveragePct` is the most the subsidy over-covers (cheapest
// calldata); `worstOveragePct` is the least (all-nonzero calldata) and can be negative — the model targets the
// realistic profile, not the worst case, so the subsidy alone need not cover an adversarial all-nonzero batch.
// The relayer's net margin on a batch is `fixedProfit + (subsidyGas - actualGas)`, so a fixed profit set above
// `worstShortfall` keeps the relayer whole for any calldata. `executionOveragePct` / `delta` compare model
// execution to measured execution — both
// exclude the 21k intrinsic and calldata — isolating the model's execution over-estimate.
//
// Calibration rows named `cal/<rail>/N=<n>` are additionally fit as `delta(N) = baseError + perItemError·N`
// per rail, so the two effects separate: `baseError` ~ the once-per-batch settlement mismodel, `perItemError`
// ~ the per-op cold-consume over-charge.
//
//   node script/measure_subsidy_coverage.mjs [outFile]   # default: out/subsidy_coverage.json
//
// Run from anywhere; the script locates the l1-contracts root from its own path.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const L1_CONTRACTS = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_FILE = resolve(process.argv[2] ?? join(L1_CONTRACTS, 'out', 'subsidy_coverage.json'));
const CONTRACT = 'OxideExitFixedProfitSubsidyManagerGasCompositionTest';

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

// The near-gas-cap `test_Coverage_MaxBatch_*` tests skip themselves unless this is set (their `-vvv` traces OOM
// the CI runner; see the contract). Coverage runs at `-vv`, so enabling them here is cheap.
const stdout = execFileSync('forge', ['test', '--match-contract', CONTRACT, '-vv'], {
  cwd: L1_CONTRACTS,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, RUN_MAX_BATCH_COVERAGE: '1' },
});

// Signed percentage of (a - b) / b to two decimals, via integer math then scaled back to a float.
const pct = (a, b) => (b === 0n ? null : Number(((a - b) * 10000n) / b) / 100);
const round2 = (x) => Math.round(x * 100) / 100;
const usd = (gas) => Math.round(gasToUsd(gas) * 1e6) / 1e6; // dollars to 6 dp (sub-cent at low gas prices)

const results = {};
for (const line of stdout.split('\n')) {
  const m = line.match(/RESULT\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
  if (!m) continue;
  const [, name, n, actualGas, subsidyGas, subsidyExecGas, execGas, calldataBytes, bestActualGas, worstActualGas] = m;
  const sub = BigInt(subsidyGas);
  const nOps = Number(n);
  // Worst-case coverage gap: gas the subsidy fails to cover when calldata is all-nonzero. Positive means the
  // fixed profit must absorb it to keep the relayer whole; negative means the subsidy still covers. Best-case
  // surplus is the extra the subsidy pays over the cheapest calldata — the relayer's typical upside.
  const worstShortfallGas = Number(worstActualGas) - Number(subsidyGas);
  const bestSurplusGas = Number(subsidyGas) - Number(bestActualGas);
  results[name] = {
    // `actualGas` is what the fixtures actually burned (a mixture of favorable scalars and nonzero
    // path/signature). `best`/`worst` reprice the same calldata layout with every value byte zero-favorable
    // or all nonzero, reporting the subsidy's coverage band across byte patterns (worst may be negative).
    actualGas: Number(actualGas),
    subsidyGas: Number(subsidyGas),
    overagePct: pct(sub, BigInt(actualGas)),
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
    execGas: Number(execGas),
    subsidyExecGas: Number(subsidyExecGas),
    // subsidyExecGas and execGas both exclude the 21k tx intrinsic and calldata, so this is a clean
    // execution-only comparison (calldata-independent).
    executionOveragePct: pct(BigInt(subsidyExecGas), BigInt(execGas)),
    delta: Number(BigInt(subsidyExecGas) - BigInt(execGas)),
    calldataBytes: Number(calldataBytes),
  };
}

if (Object.keys(results).length === 0) {
  console.error(`No RESULT lines found for ${CONTRACT}. Full forge output:\n${stdout}`);
  process.exit(1);
}

// Least-squares fit delta(N) = baseError + perItemError * N over the calibration rows of each rail.
const calByRail = {};
for (const [name, r] of Object.entries(results)) {
  const cm = name.match(/^cal\/(\w+)\/N=(\d+)$/);
  if (!cm) continue;
  (calByRail[cm[1]] ??= []).push({ n: Number(cm[2]), delta: r.delta });
}
const calibration = {};
for (const [rail, pts] of Object.entries(calByRail)) {
  pts.sort((a, b) => a.n - b.n);
  const k = pts.length;
  const sN = pts.reduce((s, p) => s + p.n, 0);
  const sD = pts.reduce((s, p) => s + p.delta, 0);
  const sNN = pts.reduce((s, p) => s + p.n * p.n, 0);
  const sND = pts.reduce((s, p) => s + p.n * p.delta, 0);
  const denom = k * sNN - sN * sN;
  const perItemError = denom === 0 ? null : (k * sND - sN * sD) / denom;
  const baseError = denom === 0 ? null : (sD - perItemError * sN) / k;
  calibration[rail] = {
    points: pts,
    baseError: baseError === null ? null : round2(baseError),
    perItemError: perItemError === null ? null : round2(perItemError),
  };
}

const output = { pricing: { ...PRICING, usdPerGas: USD_PER_GAS }, results, calibration };
mkdirSync(dirname(OUT_FILE), { recursive: true });
writeFileSync(OUT_FILE, JSON.stringify(output, null, 2) + '\n');

const sign = (p) => (p === null ? 'n/a' : `${p >= 0 ? '+' : ''}${p}%`);
for (const [name, r] of Object.entries(results)) {
  // overage band best/meas/worst, plus the worst-case shortfall per op the fixed profit must clear.
  console.log(
    `overage(best/meas/worst) ${sign(r.bestOveragePct)}/${sign(r.overagePct)}/${sign(r.worstOveragePct)}` +
      `\tworst $/op ${r.worstShortfallUsdPerOp}\t${name}`,
  );
}
for (const [rail, c] of Object.entries(calibration)) {
  console.log(`fit[${rail}] delta(N) = ${c.baseError} + ${c.perItemError}·N`);
}
console.log(`wrote ${OUT_FILE} (${Object.keys(results).length} runs)`);
