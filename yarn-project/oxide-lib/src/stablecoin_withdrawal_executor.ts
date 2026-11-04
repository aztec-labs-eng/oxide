import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type Hex, encodePacked, zeroHash } from 'viem';

import {
  type ExecutorCall,
  assertPayloadLength,
  encodeExecutorRelayerPayload,
  withdrawalExecutionAmount,
} from './executor.js';

const USER_PAYLOAD_TYPES = ['uint8', 'address', 'uint128', 'uint128', 'bytes32', 'uint128'] as const;
const USER_PAYLOAD_BYTES = 101;
const DAI_ROUTE = 2;

export interface StablecoinWithdrawalPayload {
  recipient: EthAddress;
  relayerTip: bigint;
}

/** Encode a payout of the asset as is, with no ETH for gas and no recovery: the executor's DAI route. */
export function encodeStablecoinWithdrawalPayload(payload: StablecoinWithdrawalPayload): Buffer {
  assertStablecoinWithdrawalRecipient(payload.recipient);
  return Buffer.from(
    encodePacked(USER_PAYLOAD_TYPES, [
      DAI_ROUTE,
      payload.recipient.toString() as Hex,
      0n,
      0n,
      zeroHash,
      payload.relayerTip,
    ]).slice(2),
    'hex',
  );
}

/** Read the recipient and the relayer tip of a stablecoin withdrawal payload, whatever its route. */
export function decodeStablecoinWithdrawalPayload(payload: Buffer): StablecoinWithdrawalPayload {
  assertPayloadLength(payload, USER_PAYLOAD_BYTES, 'Stablecoin withdrawal user');
  const recipient = EthAddress.fromBuffer(Buffer.from(payload.subarray(1, 21)));
  assertStablecoinWithdrawalRecipient(recipient);
  return { recipient, relayerTip: BigInt(`0x${payload.subarray(85, 101).toString('hex')}`) };
}

const STABLECOIN_USER_PAYLOAD_PARAMETERS = [
  { type: 'address' },
  { type: 'uint256' },
  { type: 'address' },
  { type: 'uint256' },
  { type: 'bytes32' },
] as const;
const STABLECOIN_USER_PAYLOAD_BYTES = 160;
const RECOVERY_COMMITMENT_BITS = 248n;

/** A withdrawal that the executor pays in USDC or USDT. Only on mainnet, where the executor's swaps exist. */
export interface StablecoinWithdrawalPayload extends StablecoinWithdrawalPayload {
  /** USDC or USDT. The executor reverts on another token. */
  outputToken: EthAddress;
  /** The least `outputToken`, in its own decimals, that `recipient` gets. */
  minOut: bigint;
  /** Opens to the account that signs `recover`. */
  recoveryCommitment: Hex;
}

export function encodeStablecoinWithdrawalPayload(payload: StablecoinWithdrawalPayload): Buffer {
  assertStablecoinWithdrawalRecipient(payload.recipient);
  assertStablecoinRecoveryCommitment(payload.recoveryCommitment);
  return Buffer.from(
    encodeAbiParameters(STABLECOIN_USER_PAYLOAD_PARAMETERS, [
      payload.recipient.toString() as Hex,
      payload.relayerTip,
      payload.outputToken.toString() as Hex,
      payload.minOut,
      payload.recoveryCommitment,
    ]).slice(2),
    'hex',
  );
}

export function decodeStablecoinWithdrawalPayload(payload: Buffer): StablecoinWithdrawalPayload {
  assertPayloadLength(payload, STABLECOIN_USER_PAYLOAD_BYTES, 'Stablecoin withdrawal user');
  assertCanonicalAddressWord(payload, 0, 'Stablecoin withdrawal recipient');
  assertCanonicalAddressWord(payload, 64, 'Stablecoin withdrawal output token');
  const [recipient, relayerTip, outputToken, minOut, recoveryCommitment] = decodeAbiParameters(
    STABLECOIN_USER_PAYLOAD_PARAMETERS,
    `0x${payload.toString('hex')}`,
  );
  const ethRecipient = EthAddress.fromString(recipient);
  assertStablecoinWithdrawalRecipient(ethRecipient);
  assertStablecoinRecoveryCommitment(recoveryCommitment);
  return {
    recipient: ethRecipient,
    relayerTip,
    outputToken: EthAddress.fromString(outputToken),
    minOut,
    recoveryCommitment,
  };
}

function assertStablecoinRecoveryCommitment(recoveryCommitment: Hex): void {
  const value = BigInt(recoveryCommitment);
  if (value === 0n || value >> RECOVERY_COMMITMENT_BITS !== 0n) {
    throw new Error('Stablecoin withdrawal recoveryCommitment must be nonzero and fit 248 bits.');
  }
}

export function assertStablecoinWithdrawalTip(
  amount: bigint,
  proverTip: bigint,
  relayerTip: bigint,
  withdrawalFee: bigint,
): void {
  const netAmount = stablecoinWithdrawalNetAmount(amount, proverTip, withdrawalFee);
  if (relayerTip > netAmount) {
    throw new Error(`Stablecoin withdrawal relayer tip ${relayerTip} exceeds the amount after the fee ${netAmount}.`);
  }
}

/** The tokens left after the withdrawal fee. Throws if none are left, because the executor then reverts. */
export function stablecoinWithdrawalNetAmount(amount: bigint, proverTip: bigint, withdrawalFee: bigint): bigint {
  const executorAmount = withdrawalExecutionAmount(amount, proverTip);
  if (executorAmount <= withdrawalFee) {
    throw new Error(
      `Stablecoin withdrawal amount after the prover tip ${executorAmount} is not above the fee ${withdrawalFee}.`,
    );
  }
  return executorAmount - withdrawalFee;
}

function assertStablecoinWithdrawalRecipient(recipient: EthAddress): void {
  if (recipient.equals(EthAddress.ZERO)) {
    throw new Error('Stablecoin withdrawal recipient must not be zero.');
  }
}

/**
 * Build the executor call that routes a refund through the canonical stablecoin withdrawal executor: the
 * executor pays `relayerTip` to the relayer-named `tipRecipient` and the remainder to `recipient`.
 */
export function buildStablecoinExecutorCall(args: {
  executor: EthAddress;
  recipient: EthAddress;
  relayerTip?: bigint;
  tipRecipient?: EthAddress;
}): ExecutorCall {
  const relayerTip = args.relayerTip ?? 0n;
  const userPayload = encodeStablecoinWithdrawalPayload({ recipient: args.recipient, relayerTip });
  const relayerPayload = encodeExecutorRelayerPayload({ tipRecipient: args.tipRecipient ?? EthAddress.ZERO });
  return { executor: args.executor, userPayload, relayerPayload };
}
