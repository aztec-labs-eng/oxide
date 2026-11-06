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
