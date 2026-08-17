import { describe, expect, it } from '@jest/globals';

import { DEFAULT_FLASHBOTS_BLOCK_RANGE, resolveL1SubmissionRpc } from './l1_submission_rpc.js';

const MAINNET = 1;

describe('resolveL1SubmissionRpc', () => {
  it('applies the default 5-block window to the URL and derives the timeouts from it', () => {
    expect(resolveL1SubmissionRpc('https://rpc.flashbots.net/fast', MAINNET, DEFAULT_FLASHBOTS_BLOCK_RANGE)).toEqual({
      l1RpcUrl: 'https://rpc.flashbots.net/fast?blockRange=5',
      txTimeoutMs: 84_000,
      stallTimeMs: 84_000,
    });
  });

  it('applies an explicit block range', () => {
    expect(resolveL1SubmissionRpc('https://rpc.flashbots.net/fast', MAINNET, 2)).toEqual({
      l1RpcUrl: 'https://rpc.flashbots.net/fast?blockRange=2',
      txTimeoutMs: 48_000,
      stallTimeMs: 48_000,
    });
  });

  it('rejects Flashbots outside fast mode', () => {
    expect(() => resolveL1SubmissionRpc('https://rpc.flashbots.net', MAINNET, 5)).toThrow(/fast mode/);
    expect(() => resolveL1SubmissionRpc('https://rpc.flashbots.net/protect', MAINNET, 5)).toThrow(/fast mode/);
  });

  it('rejects a URL that carries its own blockRange', () => {
    expect(() => resolveL1SubmissionRpc('https://rpc.flashbots.net/fast?blockRange=25', MAINNET, 5)).toThrow(
      /OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE/,
    );
  });

  it('rejects a non-positive or non-integer block range', () => {
    expect(() => resolveL1SubmissionRpc('https://rpc.flashbots.net/fast', MAINNET, 0)).toThrow(/block range/);
    expect(() => resolveL1SubmissionRpc('https://rpc.flashbots.net/fast', MAINNET, 2.5)).toThrow(/block range/);
  });

  it('rejects MEV Blocker on every endpoint', () => {
    expect(() => resolveL1SubmissionRpc('https://rpc.mevblocker.io', MAINNET, 5)).toThrow(/MEV Blocker/);
    expect(() => resolveL1SubmissionRpc('https://rpc.mevblocker.io/noreverts', MAINNET, 5)).toThrow(
      /undocumented drop window/,
    );
  });

  it('rejects bloXroute Gas Protect', () => {
    expect(() => resolveL1SubmissionRpc('https://eth.rpc.blxrbdn.com', MAINNET, 5)).toThrow(/bloXroute/);
  });

  it('rejects an unknown provider', () => {
    expect(() => resolveL1SubmissionRpc('https://eth-mainnet.example.com/v2/key', MAINNET, 5)).toThrow(
      /not a known revert-protecting private relay/,
    );
  });

  it('rejects an unparsable URL', () => {
    expect(() => resolveL1SubmissionRpc('not a url', MAINNET, 5)).toThrow(/valid L1 RPC URL/);
  });

  it('keeps the URL and takes the dev/test values on non-mainnet chains', () => {
    expect(resolveL1SubmissionRpc('http://127.0.0.1:8545', 31337, 5)).toEqual({
      l1RpcUrl: 'http://127.0.0.1:8545',
      txTimeoutMs: 30_000,
      stallTimeMs: 30_000,
    });
    expect(resolveL1SubmissionRpc('https://eth-sepolia.example.com', 11155111, 5)).toEqual({
      l1RpcUrl: 'https://eth-sepolia.example.com',
      txTimeoutMs: 30_000,
      stallTimeMs: 30_000,
    });
  });
});
