import { describe, expect, it } from '@jest/globals';

import { DEFAULT_FLASHBOTS_BLOCK_RANGE, assertNotFlashbots, resolveProtectSubmission } from './l1_submission_rpc.js';

const MAINNET = 1;
const SEPOLIA = 11155111;

describe('resolveProtectSubmission', () => {
  // The timeouts are the window plus the 4-slot missed-slot budget: (5 + 4) and (2 + 4) slots of 12s.
  it('submits through Flashbots fast mode with the default 5-block window and derives the timeouts from it', () => {
    expect(resolveProtectSubmission(MAINNET, DEFAULT_FLASHBOTS_BLOCK_RANGE)).toEqual({
      submissionL1RpcUrl: 'https://rpc.flashbots.net/fast?blockRange=5&originId=zk_money_relayer',
      protectTxStatusUrl: 'https://protect.flashbots.net/tx/',
      txTimeoutMs: 108_000,
      stallTimeMs: 108_000,
    });
  });

  it('applies an explicit block range', () => {
    expect(resolveProtectSubmission(MAINNET, 2)).toEqual({
      submissionL1RpcUrl: 'https://rpc.flashbots.net/fast?blockRange=2&originId=zk_money_relayer',
      protectTxStatusUrl: 'https://protect.flashbots.net/tx/',
      txTimeoutMs: 72_000,
      stallTimeMs: 72_000,
    });
  });

  it('rejects a non-positive or non-integer block range', () => {
    expect(() => resolveProtectSubmission(MAINNET, 0)).toThrow(/block range/);
    expect(() => resolveProtectSubmission(MAINNET, 2.5)).toThrow(/block range/);
  });

  // Sepolia is the pre-mainnet exercise of the whole submission path, so it takes the same treatment as mainnet
  // — same fast-mode path, same window, same derived timeouts — and only the host differs.
  it('submits Sepolia through its own Protect host on the same terms as mainnet', () => {
    expect(resolveProtectSubmission(SEPOLIA, DEFAULT_FLASHBOTS_BLOCK_RANGE)).toEqual({
      submissionL1RpcUrl: 'https://rpc-sepolia.flashbots.net/fast?blockRange=5&originId=zk_money_relayer',
      protectTxStatusUrl: 'https://protect-sepolia.flashbots.net/tx/',
      txTimeoutMs: 108_000,
      stallTimeMs: 108_000,
    });
  });

  it('resolves nothing on a chain with no Protect endpoint, which submits through its read RPC', () => {
    expect(resolveProtectSubmission(31337, 5)).toBeUndefined();
  });
});

describe('assertNotFlashbots', () => {
  it('rejects a Flashbots read RPC on any chain and says submission needs no configuration', () => {
    expect(() => assertNotFlashbots('https://rpc.flashbots.net')).toThrow(/not an L1 read RPC/);
    expect(() => assertNotFlashbots('https://rpc.flashbots.net/fast')).toThrow(/goes to Protect on its own/);
    expect(() => assertNotFlashbots('https://rpc.flashbots.net/fast?blockRange=5')).toThrow(/not an L1 read RPC/);
  });

  it('rejects the per-chain Protect hosts, not just the mainnet one', () => {
    expect(() => assertNotFlashbots('https://rpc-sepolia.flashbots.net')).toThrow(/not an L1 read RPC/);
  });

  it('accepts a normal RPC and rejects an unparsable one', () => {
    expect(() => assertNotFlashbots('https://eth-mainnet.example.com/v2/key')).not.toThrow();
    expect(() => assertNotFlashbots('http://127.0.0.1:8545')).not.toThrow();
    expect(() => assertNotFlashbots('not a url')).toThrow(/valid URL/);
  });
});
