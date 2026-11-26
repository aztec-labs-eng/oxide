import { describe, expect, it } from '@jest/globals';

import { SOLANA_RECIPIENT, SOLANA_RECIPIENT_BYTES, SOLANA_USDC, SOLANA_USDC_BYTES } from './test_helpers.js';
import { destinationBytes32, isSameDestination, stepMinOut } from './utils.js';

const EVM = { kind: 'evm', chainId: 8_453, token: `0x${'ab'.repeat(20)}` } as const;
const SOLANA = { kind: 'solana', token: SOLANA_USDC } as const;

describe('stepMinOut', () => {
  const quote = { expectedOut: 2_495_000_000n };

  it('takes the minOut of the caller', () => {
    expect(stepMinOut(quote, { minOut: 7n })).toBe(7n);
  });

  it('takes the basis points off the expected output, rounded down', () => {
    expect(stepMinOut(quote, { maxSlippageBps: 30 })).toBe(2_487_515_000n);
    expect(stepMinOut({ expectedOut: 999n }, { maxSlippageBps: 30 })).toBe(996n);
  });

  it('rejects a slippage that is not an integer from 0 to 9999', () => {
    for (const bps of [-1, 1.5, 10_000]) {
      expect(() => stepMinOut(quote, { maxSlippageBps: bps })).toThrow(/maxSlippageBps/);
    }
  });
});

describe('destinationBytes32', () => {
  it('left-pads an EVM address', () => {
    expect(destinationBytes32(EVM, `0x${'11'.repeat(20)}`)).toBe(`0x${'00'.repeat(12)}${'11'.repeat(20)}`);
  });

  it('decodes a Solana key to its 32 bytes', () => {
    expect(destinationBytes32(SOLANA, SOLANA_USDC)).toBe(SOLANA_USDC_BYTES);
    expect(destinationBytes32(SOLANA, SOLANA_RECIPIENT)).toBe(SOLANA_RECIPIENT_BYTES);
    expect(destinationBytes32(SOLANA, '1'.repeat(32))).toBe(`0x${'00'.repeat(32)}`);
  });

  it('rejects an address in another format than the destination', () => {
    expect(() => destinationBytes32(EVM, SOLANA.token)).toThrow('is not an EVM address');
    expect(() => destinationBytes32(SOLANA, EVM.token)).toThrow('is not a base58 Solana address');
  });

  it('rejects a Solana address that is not 32 bytes', () => {
    expect(() => destinationBytes32(SOLANA, '1111')).toThrow('has 4 bytes, not 32');
    expect(() => destinationBytes32(SOLANA, `${SOLANA.token}1`)).toThrow('has 33 bytes, not 32');
  });
});

describe('isSameDestination', () => {
  it('matches an EVM token in any case on the same chain', () => {
    expect(isSameDestination(EVM, { ...EVM, token: `0x${'AB'.repeat(20)}` as const })).toBe(true);
    expect(isSameDestination(EVM, { ...EVM, chainId: 10 })).toBe(false);
  });

  it('matches a Solana mint exactly', () => {
    expect(isSameDestination(SOLANA, { ...SOLANA })).toBe(true);
    expect(isSameDestination(SOLANA, { ...SOLANA, token: SOLANA.token.toLowerCase() })).toBe(false);
  });

  it('never matches destinations of different kinds', () => {
    expect(isSameDestination(EVM, SOLANA)).toBe(false);
    expect(isSameDestination(SOLANA, EVM)).toBe(false);
  });
});
