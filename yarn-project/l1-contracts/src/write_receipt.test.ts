import { jest } from '@jest/globals';
import type { Hex, TransactionReceipt } from 'viem';

import { type ReceiptClient, maybeWaitForReceipt } from './write_receipt.js';

describe('maybeWaitForReceipt', () => {
  const txHash: Hex = '0xabc';

  function makeClient(status: TransactionReceipt['status']): ReceiptClient {
    const receipt = { status, blockNumber: 10n } as TransactionReceipt;
    return {
      waitForTransactionReceipt: jest.fn((_args: { hash: Hex }) => Promise.resolve(receipt)),
      getBlockNumber: jest.fn((_args?: { cacheTime?: number }) => Promise.resolve(10n)),
    };
  }

  test('skips the receipt entirely without waitForReceipt', async () => {
    const client = makeClient('success');
    const result = await maybeWaitForReceipt(client, txHash, {});
    expect(result).toEqual({ txHash, receipt: undefined });
    expect(client.waitForTransactionReceipt).not.toHaveBeenCalled();
  });

  test('returns the receipt of a successful tx', async () => {
    const client = makeClient('success');
    const result = await maybeWaitForReceipt(client, txHash, { waitForReceipt: true });
    expect(result.txHash).toBe(txHash);
    expect(result.receipt?.status).toBe('success');
  });

  test('throws on a reverted tx instead of returning its receipt', async () => {
    const client = makeClient('reverted');
    await expect(maybeWaitForReceipt(client, txHash, { waitForReceipt: true })).rejects.toThrow(
      /0xabc reverted in block 10/,
    );
  });
});
