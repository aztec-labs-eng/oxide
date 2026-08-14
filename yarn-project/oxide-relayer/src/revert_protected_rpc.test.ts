import { describe, expect, it } from '@jest/globals';

import { DEFAULT_FLASHBOTS_BLOCK_RANGE, resolveRevertProtectedRpc } from './revert_protected_rpc.js';

const MAINNET = 1;

describe('resolveRevertProtectedRpc', () => {
  it('applies the default 5-block window to the URL and derives the timeouts from it', () => {
    expect(resolveRevertProtectedRpc('https://rpc.flashbots.net/fast', MAINNET, DEFAULT_FLASHBOTS_BLOCK_RANGE)).toEqual(
      {
        l1RpcUrl: 'https://rpc.flashbots.net/fast?blockRange=5',
        txTimeoutMs: 84_000,
        stallTimeMs: 84_000,
      },
    );
  });

  it('applies an explicit block range', () => {
    expect(resolveRevertProtectedRpc('https://rpc.flashbots.net/fast', MAINNET, 2)).toEqual({
      l1RpcUrl: 'https://rpc.flashbots.net/fast?blockRange=2',
      txTimeoutMs: 48_000,
      stallTimeMs: 48_000,
    });
  });

  it('rejects Flashbots outside fast mode', () => {
    expect(() => resolveRevertProtectedRpc('https://rpc.flashbots.net', MAINNET, 5)).toThrow(/fast mode/);
    expect(() => resolveRevertProtectedRpc('https://rpc.flashbots.net/protect', MAINNET, 5)).toThrow(/fast mode/);
  });

  it('rejects a URL that carries its own blockRange', () => {
    expect(() => resolveRevertProtectedRpc('https://rpc.flashbots.net/fast?blockRange=25', MAINNET, 5)).toThrow(
      /OXIDE_RELAYER_FLASHBOTS_BLOCK_RANGE/,
    );
  });

  it('rejects a non-positive or non-integer block range', () => {
    expect(() => resolveRevertProtectedRpc('https://rpc.flashbots.net/fast', MAINNET, 0)).toThrow(/block range/);
    expect(() => resolveRevertProtectedRpc('https://rpc.flashbots.net/fast', MAINNET, 2.5)).toThrow(/block range/);
  });

  it('rejects MEV Blocker on every endpoint', () => {
    expect(() => resolveRevertProtectedRpc('https://rpc.mevblocker.io', MAINNET, 5)).toThrow(/MEV Blocker/);
    expect(() => resolveRevertProtectedRpc('https://rpc.mevblocker.io/noreverts', MAINNET, 5)).toThrow(
      /undocumented drop window/,
    );
  });

  it('rejects bloXroute Gas Protect', () => {
    expect(() => resolveRevertProtectedRpc('https://eth.rpc.blxrbdn.com', MAINNET, 5)).toThrow(/bloXroute/);
  });

  it('rejects an unknown provider', () => {
    expect(() => resolveRevertProtectedRpc('https://eth-mainnet.example.com/v2/key', MAINNET, 5)).toThrow(
      /not a known revert-protecting private relay/,
    );
  });

  it('rejects an unparsable URL', () => {
    expect(() => resolveRevertProtectedRpc('not a url', MAINNET, 5)).toThrow(/valid L1 RPC URL/);
  });

  it('is a no-op on non-mainnet chains', () => {
    expect(resolveRevertProtectedRpc('http://127.0.0.1:8545', 31337, 5)).toBeUndefined();
    expect(resolveRevertProtectedRpc('https://eth-sepolia.example.com', 11155111, 5)).toBeUndefined();
  });
});
