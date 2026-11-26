import { isAddress, isAddressEqual, pad } from 'viem';

import type { BridgeDestination, Quote, SwapStepOptions } from './types.js';

export function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export function stepMinOut(quote: Quote, options: SwapStepOptions) {
  return 'minOut' in options ? options.minOut : subtractSlippage(quote.expectedOut, options.maxSlippageBps);
}

/** As bridges name an account: a left-padded EVM address, or the 32 bytes of a Solana key. */
export function destinationBytes32(destination: BridgeDestination, address: string) {
  return destination.kind === 'evm' ? evmBytes32(address) : solanaBytes32(address);
}

export function isSameDestination(candidate: BridgeDestination, destination: BridgeDestination) {
  if (candidate.kind === 'evm' || destination.kind === 'evm') {
    return (
      candidate.kind === 'evm' &&
      destination.kind === 'evm' &&
      candidate.chainId === destination.chainId &&
      isAddressEqual(candidate.token, destination.token)
    );
  }
  return candidate.token === destination.token;
}

function evmBytes32(address: string) {
  if (!isAddress(address, { strict: false })) {
    throw new Error(`${address} is not an EVM address`);
  }
  return pad(address, { size: 32 });
}

/** Decodes a base58 Solana key into its 32 bytes. */
function solanaBytes32(address: string) {
  let value = 0n;
  for (const char of address) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) {
      throw new Error(`${address} is not a base58 Solana address`);
    }
    value = value * 58n + BigInt(digit);
  }
  // Each leading '1' is a zero byte.
  const zeroBytes = address.length - address.replace(/^1+/, '').length;
  const digits = value === 0n ? '' : value.toString(16);
  const bytes = zeroBytes + Math.ceil(digits.length / 2);
  if (bytes !== 32) {
    throw new Error(`The Solana address ${address} has ${bytes} bytes, not 32`);
  }
  return pad(`0x${digits}`, { size: 32 });
}

function subtractSlippage(amount: bigint, maxSlippageBps: number): bigint {
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= BPS_DENOMINATOR) {
    throw new Error(`maxSlippageBps (${maxSlippageBps}) must be an integer from 0 to ${BPS_DENOMINATOR - 1}`);
  }
  return (amount * BigInt(BPS_DENOMINATOR - maxSlippageBps)) / BigInt(BPS_DENOMINATOR);
}

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const BPS_DENOMINATOR = 10_000;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
