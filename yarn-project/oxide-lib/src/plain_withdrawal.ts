import type { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

import { getUserPayloadHash } from './content_hash.js';

const USER_PAYLOAD_PARAMETERS = [{ type: 'address' }, { type: 'uint256' }] as const;
const RELAYER_PAYLOAD_PARAMETERS = [{ type: 'address' }, { type: 'address' }] as const;
const ENCODED_PAYLOAD_BYTES = 64;

export interface PlainWithdrawalPayload {
  recipient: EthAddress;
  relayerTip: bigint;
}

export interface PlainRelayerPayload {
  tipRecipient: EthAddress;
  subsidyManager: EthAddress;
}

export function encodePlainWithdrawalPayload(payload: PlainWithdrawalPayload): Buffer {
  assertPlainWithdrawalRecipient(payload.recipient);
  return Buffer.from(
    encodeAbiParameters(USER_PAYLOAD_PARAMETERS, [payload.recipient.toString() as Hex, payload.relayerTip]).slice(2),
    'hex',
  );
}

export function decodePlainWithdrawalPayload(payload: Buffer): PlainWithdrawalPayload {
  assertPayloadLength(payload, 'Plain withdrawal user');
  assertCanonicalAddressWord(payload, 0, 'Plain withdrawal recipient');
  const [recipient, relayerTip] = decodeAbiParameters(USER_PAYLOAD_PARAMETERS, `0x${payload.toString('hex')}`);
  const ethRecipient = EthAddress.fromString(recipient);
  assertPlainWithdrawalRecipient(ethRecipient);
  return { recipient: ethRecipient, relayerTip };
}

export function encodePlainRelayerPayload(payload: PlainRelayerPayload): Buffer {
  return Buffer.from(
    encodeAbiParameters(RELAYER_PAYLOAD_PARAMETERS, [
      payload.tipRecipient.toString() as Hex,
      payload.subsidyManager.toString() as Hex,
    ]).slice(2),
    'hex',
  );
}

export function decodePlainRelayerPayload(payload: Buffer): PlainRelayerPayload {
  assertPayloadLength(payload, 'Plain withdrawal relayer');
  assertCanonicalAddressWord(payload, 0, 'Plain withdrawal tip recipient');
  assertCanonicalAddressWord(payload, 32, 'Plain withdrawal subsidy manager');
  const [tipRecipient, subsidyManager] = decodeAbiParameters(
    RELAYER_PAYLOAD_PARAMETERS,
    `0x${payload.toString('hex')}`,
  );
  return { tipRecipient: EthAddress.fromString(tipRecipient), subsidyManager: EthAddress.fromString(subsidyManager) };
}

export function assertPlainWithdrawalTip(
  amount: bigint,
  proverTip: bigint,
  relayerTip: bigint,
  fpcFundingCut: bigint,
  frozen: boolean,
): void {
  if (proverTip > amount) {
    throw new Error('Withdrawal prover tip exceeds the withdrawal amount.');
  }
  const beforeCut = amount - proverTip;
  const executorAmount = frozen ? beforeCut : beforeCut - (fpcFundingCut < beforeCut ? fpcFundingCut : beforeCut);
  if (relayerTip > executorAmount) {
    throw new Error(`Plain withdrawal relayer tip ${relayerTip} exceeds executor amount ${executorAmount}.`);
  }
}

function assertPayloadLength(payload: Buffer, label: string): void {
  if (payload.length !== ENCODED_PAYLOAD_BYTES) {
    throw new Error(`${label} payload must contain exactly ${ENCODED_PAYLOAD_BYTES} bytes.`);
  }
}

function assertCanonicalAddressWord(payload: Buffer, offset: number, label: string): void {
  if (payload.subarray(offset, offset + 12).some(byte => byte !== 0)) {
    throw new Error(`${label} address has non-zero padding.`);
  }
}

function assertPlainWithdrawalRecipient(recipient: EthAddress): void {
  if (recipient.equals(EthAddress.ZERO)) {
    throw new Error('Plain withdrawal recipient must not be zero.');
  }
}

/** Executor hand-off the portal commits to and calls once a refund verifies. */
export interface PlainRefundDispatch {
  executor: EthAddress;
  userPayloadHash: Fr;
  userPayload: Buffer;
  relayerPayload: Buffer;
}

/**
 * Build the refund dispatch that routes a refund through the canonical plain withdrawal executor: the
 * executor pays `relayerTip` to the relayer-named `tipRecipient` and the remainder to `recipient`.
 */
export function buildPlainRefundDispatch(args: {
  executor: EthAddress;
  recipient: EthAddress;
  relayerTip?: bigint;
  tipRecipient?: EthAddress;
  subsidyManager?: EthAddress;
}): PlainRefundDispatch {
  const relayerTip = args.relayerTip ?? 0n;
  const userPayload = encodePlainWithdrawalPayload({ recipient: args.recipient, relayerTip });
  const relayerPayload = encodePlainRelayerPayload({
    tipRecipient: args.tipRecipient ?? EthAddress.ZERO,
    subsidyManager: args.subsidyManager ?? EthAddress.ZERO,
  });
  return { executor: args.executor, userPayloadHash: getUserPayloadHash(userPayload), userPayload, relayerPayload };
}
