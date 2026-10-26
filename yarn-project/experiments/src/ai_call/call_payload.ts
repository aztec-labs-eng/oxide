import type { Fr } from '@aztec-labs/foundation/curves/bn254';

import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';

import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters, isAddress, isHex, zeroAddress } from 'viem';

/** `CallExecutor.MAX_OUTPUT_CHECKS`. */
export const MAX_OUTPUT_CHECKS = 8;

/**
 * Mirror of `CallExecutor.OutputCheck`. The call must raise `token`'s balance of `account` by at least `minDelta`.
 * With a `query`, the executor reads the first word that `token` returns for it instead of a balance.
 */
export interface OutputCheck {
  /** The ERC-20 to check, the zero address for ETH, or the contract that answers `query`. */
  token: Address;
  account: Address;
  minDelta: bigint;
  /** Empty for a balance. Otherwise the calldata of a view call, for example a lending position. */
  query: Hex;
}

/** Mirror of `CallExecutor.UserPayload`. */
export interface CallPayload {
  target: Address;
  callData: Hex;
  /** The most portal asset the call can take from the executor. The executor approves exactly this to `target`. */
  maxSpend: bigint;
  /** Zero, or the Permit2 contract that the target pulls the asset through. */
  permit2: Address;
  /** The executor pays it to the relayer when the call settles. */
  relayerTip: bigint;
  /** The executor pays it to the relayer instead of `relayerTip` on every fallback path. */
  fallbackRelayerTip: bigint;
  /** The executor redeposits fallback funds and any leftover into the portal under this commitment. */
  fallbackRecipientCommitment: Hex;
  /** Receives fallback funds directly when the portal is frozen. */
  postFreezeFallbackRecipient: Address;
  /** Unix seconds. After it, the executor skips the call and falls back. */
  deadline: bigint;
  /** The gas the executor forwards to the call. A relay with less gas reverts. */
  minGas: bigint;
  outputChecks: OutputCheck[];
}

const CALL_PAYLOAD_PARAMETERS = [
  {
    type: 'tuple',
    components: [
      { name: 'target', type: 'address' },
      { name: 'callData', type: 'bytes' },
      { name: 'maxSpend', type: 'uint256' },
      { name: 'permit2', type: 'address' },
      { name: 'relayerTip', type: 'uint256' },
      { name: 'fallbackRelayerTip', type: 'uint256' },
      { name: 'fallbackRecipientCommitment', type: 'bytes32' },
      { name: 'postFreezeFallbackRecipient', type: 'address' },
      { name: 'deadline', type: 'uint256' },
      { name: 'minGas', type: 'uint256' },
      {
        name: 'outputChecks',
        type: 'tuple[]',
        components: [
          { name: 'token', type: 'address' },
          { name: 'account', type: 'address' },
          { name: 'minDelta', type: 'uint256' },
          { name: 'query', type: 'bytes' },
        ],
      },
    ],
  },
] as const;

/** Must match `abi.decode(_userPayload, (UserPayload))` in `CallExecutor`. */
export function encodeCallPayload(payload: CallPayload): Hex {
  return encodeAbiParameters(CALL_PAYLOAD_PARAMETERS, [{ ...payload, outputChecks: [...payload.outputChecks] }]);
}

export function decodeCallPayload(encoded: Hex): CallPayload {
  const [payload] = decodeAbiParameters(CALL_PAYLOAD_PARAMETERS, encoded);
  return { ...payload, outputChecks: [...payload.outputChecks] };
}

/**
 * Throws when the executor cannot run the call, or cannot fall back, for a withdrawal that gives it
 * `executorAmount`. The executor falls back on a payload that it cannot run, but it reverts on a payload that it
 * cannot fall back with. Such a withdrawal stays locked in the portal, so the wallet must refuse it.
 */
export function assertCallPayload(payload: CallPayload, executorAmount: bigint): void {
  if (!isAddress(payload.target) || payload.target === zeroAddress) {
    throw new Error('The call target must be a non-zero address.');
  }
  if (!isHex(payload.callData)) {
    throw new Error('The call data must be hex.');
  }
  if (!isAddress(payload.permit2)) {
    throw new Error('Permit2 must be an address, or zero for a plain approval.');
  }
  if (payload.relayerTip > executorAmount) {
    throw new Error(`The relayer tip ${payload.relayerTip} exceeds the executor amount ${executorAmount}.`);
  }
  if (payload.fallbackRelayerTip > executorAmount) {
    throw new Error(`The fallback tip ${payload.fallbackRelayerTip} exceeds the executor amount ${executorAmount}.`);
  }
  if (payload.fallbackRelayerTip > payload.relayerTip) {
    throw new Error('The fallback tip must not exceed the relayer tip, or a relayer gains from a fallback.');
  }
  if (payload.maxSpend > executorAmount - payload.relayerTip) {
    throw new Error(`maxSpend ${payload.maxSpend} exceeds the amount after the tip.`);
  }
  if (
    !isHex(payload.fallbackRecipientCommitment, { strict: true }) ||
    BigInt(payload.fallbackRecipientCommitment) === 0n
  ) {
    throw new Error('The fallback recipient commitment must be non-zero.');
  }
  if (!isAddress(payload.postFreezeFallbackRecipient) || payload.postFreezeFallbackRecipient === zeroAddress) {
    throw new Error('The post-freeze fallback recipient must be a non-zero address.');
  }
  if (payload.outputChecks.length === 0 || payload.outputChecks.length > MAX_OUTPUT_CHECKS) {
    throw new Error(`The payload needs 1 to ${MAX_OUTPUT_CHECKS} output checks.`);
  }
  for (const check of payload.outputChecks) {
    if (!isAddress(check.token) || !isAddress(check.account) || check.account === zeroAddress) {
      throw new Error('Each output check needs a token address and a non-zero account.');
    }
    if (!isHex(check.query) || (check.query !== '0x' && check.token === zeroAddress)) {
      throw new Error('A query check needs hex calldata and a contract to ask.');
    }
  }
}

/** The encoded user payload and the hash the L2 withdrawal commits to. */
export interface BuiltCallPayload {
  userPayload: Buffer;
  userPayloadHash: Fr;
}

/** Checks, encodes and hashes a payload for a withdrawal that gives the executor `executorAmount`. */
export function buildCallPayload(payload: CallPayload, executorAmount: bigint): BuiltCallPayload {
  assertCallPayload(payload, executorAmount);
  const userPayload = Buffer.from(encodeCallPayload(payload).slice(2), 'hex');
  return { userPayload, userPayloadHash: getUserPayloadHash(userPayload) };
}
