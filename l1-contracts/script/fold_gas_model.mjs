#!/usr/bin/env node
// Folds the three raw measured slices in `generated/` into the single simplified gas model the on-chain
// `WithdrawalSubsidyManager` consumes (`config/oxide_subsidy_gas_model.json`).
//
//   node script/fold_gas_model.mjs [inDir] [outFile]
//     inDir   default: generated/   (raw {pool,oxide_portal,withdrawal_subsidy}_gas_model.json from measure_gas_models.mjs)
//     outFile default: config/oxide_subsidy_gas_model.json
//
// The manager's quote is fully static — no pathLength, frozen-note count, or balanceOf branches. This step
// bakes those in, using fixed assumptions:
//   - path length 5 per membership walk (withdraw/proverWithdraw once; refundUnprocessedDeposit once for the
//     Inbox path);
//   - 10 frozen notes for refundFrozenNotes;
//   - every recipient (withdrawal recipient and tip/subsidy reward recipient alike) is already funded, so no
//     zero→non-zero balance premium is charged;
//   - the outbox `consume` word flips zero→non-zero for each withdraw;
//   - a tip release and cold-start every batch.
//
// Batch base / per-item are the Pool + subsidy-manager sums; the processor rail uses the best-effort (skip)
// figures so strict and AllowingSkip batches price identically.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const L1_CONTRACTS = dirname(dirname(fileURLToPath(import.meta.url)));
const IN_DIR = resolve(process.argv[2] ?? join(L1_CONTRACTS, 'generated'));
const OUT_FILE = resolve(process.argv[3] ?? join(L1_CONTRACTS, 'config', 'oxide_subsidy_gas_model.json'));

const PATH_LEN = 5n;
const FROZEN_NOTE_COUNT = 10n;

const read = name => {
  const raw = JSON.parse(readFileSync(join(IN_DIR, name), 'utf8'));
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, BigInt(v)]));
};
const pool = read('pool_gas_model.json');
const portal = read('oxide_portal_gas_model.json');
const fp = read('withdrawal_subsidy_gas_model.json');

// Membership walks folded into each op at PATH_LEN steps; which ops consume an Outbox message.
const PATH_WALKS = {
  withdraw: 1n,
  refundFrozenNotes: 0n,
  refundFrozenDeposit: 0n,
  refundUnprocessedDeposit: 1n,
  proverWithdraw: 1n,
};
const CONSUMES_OUTBOX = new Set(['withdraw']);

const pathGas = walks => (portal.pathStepGas + portal.perPathStepCalldataGas) * PATH_LEN * walks;

const opGas = suffix =>
  portal[`baseGas_${suffix}`] +
  portal[`baseCalldataGas_${suffix}`] +
  pathGas(PATH_WALKS[suffix]) +
  (CONSUMES_OUTBOX.has(suffix) ? portal.outboxConsumeGasPremium : 0n) +
  (suffix === 'refundFrozenNotes' ? (portal.perFrozenNoteGas + portal.perFrozenNoteCalldataGas) * FROZEN_NOTE_COUNT : 0n);

const model = {
  // Processor rail uses the skip figures (>= strict), so strict and AllowingSkip price identically.
  processorBatchBaseGas:
    pool.poolProcessorSkipBatchBaseGas +
    fp.subsidyManagerProcessorSkipBatchBaseGas +
    pool.processorStrictBatchBaseCalldataGas +
    fp.processorColdStartGasPremium +
    portal.releaseTipGas,
  processorPerItemGas:
    pool.poolProcessorSkipPerItemGas + fp.subsidyManagerProcessorSkipPerItemGas + pool.perWithdrawalCalldataGas,
  proverBatchBaseGas:
    pool.poolProverStrictBatchBaseGas +
    fp.subsidyManagerProverStrictBatchBaseGas +
    pool.proverBatchBaseCalldataGas +
    fp.proverColdStartGasPremium +
    portal.releaseTipGas +
    portal.proverReleaseTipGasPremium,
  proverPerItemGas:
    pool.poolProverStrictPerItemGas + fp.subsidyManagerProverStrictPerItemGas + pool.perProverClaimCalldataGas,
  opGas_withdraw: opGas('withdraw'),
  opGas_refundFrozenNotes: opGas('refundFrozenNotes'),
  opGas_refundFrozenDeposit: opGas('refundFrozenDeposit'),
  opGas_refundUnprocessedDeposit: opGas('refundUnprocessedDeposit'),
  opGas_proverWithdraw: opGas('proverWithdraw'),
};

mkdirSync(dirname(OUT_FILE), { recursive: true });
writeFileSync(OUT_FILE, JSON.stringify(model, (_k, v) => (typeof v === 'bigint' ? Number(v) : v), 2) + '\n');
console.log(`wrote ${OUT_FILE} (${Object.keys(model).length} fields)`);
