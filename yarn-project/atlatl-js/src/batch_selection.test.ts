import { describe, expect, it } from '@jest/globals';

import { selectProfitableBatch } from './batch_selection.js';
import { L1_TRANSACTION_GAS_CAP } from './types.js';

// Minimal stand-in for a batch candidate — selectProfitableBatch only reads the tip (via tipOf) and otherwise
// treats candidates opaquely. `id` captures submission order so tests can assert it is preserved.
interface Job {
  tip: bigint;
  id: number;
}

const tipOf = (job: Job) => job.tip;

// `n` jobs whose tips are assigned by `tip(i)` (default 0); `id` is the creation (submission) index.
const jobs = (n: number, tip: (i: number) => bigint = () => 0n): Job[] =>
  Array.from({ length: n }, (_, i) => ({ tip: tip(i), id: i }));

describe('selectProfitableBatch', () => {
  // Synthetic gas model: base overhead + a flat per-item cost, matching the real quote's shape.
  const BASE_GAS = 200_000n;
  const PER_ITEM_GAS = 150_000n;
  const gasQuote = (batch: readonly Job[]) =>
    Promise.resolve({ totalGas: BASE_GAS + PER_ITEM_GAS * BigInt(batch.length), subsidy: 0n });
  const alwaysProfitable = () => Promise.resolve(true);

  it('never selects a batch whose total gas exceeds the tx gas cap', async () => {
    const { batch, quote } = await selectProfitableBatch(jobs(500), gasQuote, {
      tipOf,
      maxItemsPerBatch: Number.MAX_SAFE_INTEGER,
      maxBatchGas: L1_TRANSACTION_GAS_CAP,
      isBatchProfitable: alwaysProfitable,
    });

    expect(quote.totalGas).toBeLessThanOrEqual(L1_TRANSACTION_GAS_CAP);
    // Maximal: one more item would cross the cap.
    expect(BASE_GAS + PER_ITEM_GAS * BigInt(batch.length + 1)).toBeGreaterThan(L1_TRANSACTION_GAS_CAP);
  });

  it('caps the batch at maxItemsPerBatch when gas is not the binding constraint', async () => {
    const cheap = (batch: readonly Job[]) =>
      Promise.resolve({ totalGas: BASE_GAS + 1_000n * BigInt(batch.length), subsidy: 0n });
    const { batch, quote } = await selectProfitableBatch(jobs(500), cheap, {
      tipOf,
      maxItemsPerBatch: 100,
      maxBatchGas: L1_TRANSACTION_GAS_CAP,
      isBatchProfitable: alwaysProfitable,
    });

    expect(batch.length).toBe(100);
    expect(quote.totalGas).toBeLessThanOrEqual(L1_TRANSACTION_GAS_CAP);
  });

  it('fills all candidates when no item cap is set', async () => {
    const cheap = (batch: readonly Job[]) =>
      Promise.resolve({ totalGas: BASE_GAS + 1_000n * BigInt(batch.length), subsidy: 0n });
    const { batch } = await selectProfitableBatch(jobs(500), cheap, {
      tipOf,
      maxBatchGas: L1_TRANSACTION_GAS_CAP,
      isBatchProfitable: alwaysProfitable,
    });

    expect(batch.length).toBe(500);
  });

  it('honours both caps: the item cap and the gas cap are each respected', async () => {
    const { batch, quote } = await selectProfitableBatch(jobs(500), gasQuote, {
      tipOf,
      maxItemsPerBatch: 100,
      maxBatchGas: L1_TRANSACTION_GAS_CAP,
      isBatchProfitable: alwaysProfitable,
    });

    expect(batch.length).toBeLessThanOrEqual(100);
    expect(quote.totalGas).toBeLessThanOrEqual(L1_TRANSACTION_GAS_CAP);
  });

  it('trims the lowest-tip jobs until the batch clears the profit floor', async () => {
    // Model an all-or-nothing reserve that only covers 3 items: profitable only at <= 3 items.
    const profitableItems = 3;
    const threshold = BASE_GAS + PER_ITEM_GAS * BigInt(profitableItems);
    const isBatchProfitable = (gas: bigint) => Promise.resolve(gas <= threshold);

    const { batch } = await selectProfitableBatch(
      jobs(10, i => BigInt(i)),
      gasQuote,
      {
        tipOf,
        maxItemsPerBatch: Number.MAX_SAFE_INTEGER,
        maxBatchGas: L1_TRANSACTION_GAS_CAP,
        isBatchProfitable,
      },
    );

    // Keeps the three highest-tip jobs, in tip-descending order.
    expect(batch.map(tipOf)).toEqual([9n, 8n, 7n]);
  });

  it('keeps equal-tip jobs in submission order (stable sort), so an earlier submission processes first', async () => {
    // Two tip levels interleaved; `id` is the submission order. Equal-tip jobs must not be reordered.
    const candidates: Job[] = [
      { tip: 5n, id: 0 },
      { tip: 3n, id: 1 },
      { tip: 5n, id: 2 },
      { tip: 3n, id: 3 },
      { tip: 5n, id: 4 },
    ];

    const { batch } = await selectProfitableBatch(candidates, gasQuote, {
      tipOf,
      maxItemsPerBatch: Number.MAX_SAFE_INTEGER,
      maxBatchGas: L1_TRANSACTION_GAS_CAP,
      isBatchProfitable: alwaysProfitable,
    });

    // Sorted by tip descending, but within each tip the original submission order is preserved: the tip-5
    // group (0, 2, 4) ahead of the tip-3 group (1, 3), each still in submission order.
    expect(batch.map(job => job.id)).toEqual([0, 2, 4, 1, 3]);
  });

  it('returns an empty batch when no sub-batch is profitable', async () => {
    const { batch } = await selectProfitableBatch(
      jobs(5, i => BigInt(i)),
      gasQuote,
      {
        tipOf,
        maxItemsPerBatch: 100,
        maxBatchGas: L1_TRANSACTION_GAS_CAP,
        isBatchProfitable: () => Promise.resolve(false),
      },
    );

    expect(batch).toEqual([]);
  });

  it('returns the selected batch alongside its final quote, so callers need not re-quote', async () => {
    const { batch, quote } = await selectProfitableBatch(jobs(3), gasQuote, {
      tipOf,
      maxItemsPerBatch: Number.MAX_SAFE_INTEGER,
      maxBatchGas: L1_TRANSACTION_GAS_CAP,
      isBatchProfitable: alwaysProfitable,
    });

    expect(quote).toEqual(await gasQuote(batch));
  });

  it('returns a zero quote for an empty batch', async () => {
    const { batch, quote } = await selectProfitableBatch(
      jobs(2, i => BigInt(i)),
      gasQuote,
      {
        tipOf,
        maxItemsPerBatch: 100,
        maxBatchGas: L1_TRANSACTION_GAS_CAP,
        isBatchProfitable: () => Promise.resolve(false),
      },
    );

    expect(batch).toEqual([]);
    expect(quote).toEqual({ totalGas: 0n, subsidy: 0n });
  });
});
