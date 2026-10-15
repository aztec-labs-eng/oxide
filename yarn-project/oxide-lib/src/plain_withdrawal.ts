import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

const USER_PAYLOAD_PARAMETERS = [{ type: 'address' }, { type: 'uint256' }] as const;
const RELAYER_PAYLOAD_PARAMETERS = [{ type: 'address' }] as const;
const USER_PAYLOAD_BYTES = 64;
const RELAYER_PAYLOAD_BYTES = 32;

export interface PlainWithdrawalPayload {
  recipient: EthAddress;
  relayerTip: bigint;
}

export interface PlainRelayerPayload {
  tipRecipient: EthAddress;
}

export function encodePlainWithdrawalPayload(payload: PlainWithdrawalPayload): Buffer {
  assertPlainWithdrawalRecipient(payload.recipient);
  return Buffer.from(
    encodeAbiParameters(USER_PAYLOAD_PARAMETERS, [payload.recipient.toString() as Hex, payload.relayerTip]).slice(2),
    'hex',
  );
}

export function decodePlainWithdrawalPayload(payload: Buffer): PlainWithdrawalPayload {
  assertPayloadLength(payload, USER_PAYLOAD_BYTES, 'Plain withdrawal user');
  assertCanonicalAddressWord(payload, 0, 'Plain withdrawal recipient');
  const [recipient, relayerTip] = decodeAbiParameters(USER_PAYLOAD_PARAMETERS, `0x${payload.toString('hex')}`);
  const ethRecipient = EthAddress.fromString(recipient);
  assertPlainWithdrawalRecipient(ethRecipient);
  return { recipient: ethRecipient, relayerTip };
}

export function encodePlainRelayerPayload(payload: PlainRelayerPayload): Buffer {
  return Buffer.from(
    encodeAbiParameters(RELAYER_PAYLOAD_PARAMETERS, [payload.tipRecipient.toString() as Hex]).slice(2),
    'hex',
  );
}

export function decodePlainRelayerPayload(payload: Buffer): PlainRelayerPayload {
  assertPayloadLength(payload, RELAYER_PAYLOAD_BYTES, 'Plain withdrawal relayer');
  assertCanonicalAddressWord(payload, 0, 'Plain withdrawal tip recipient');
  const [tipRecipient] = decodeAbiParameters(RELAYER_PAYLOAD_PARAMETERS, `0x${payload.toString('hex')}`);
  return { tipRecipient: EthAddress.fromString(tipRecipient) };
}

export function assertPlainWithdrawalTip(
  amount: bigint,
  proverTip: bigint,
  relayerTip: bigint,
  withdrawalFee: bigint,
): void {
  if (proverTip > amount) {
    throw new Error('Withdrawal prover tip exceeds the withdrawal amount.');
  }
  const netAmount = plainWithdrawalNetAmount(amount, proverTip, withdrawalFee);
  if (relayerTip > netAmount) {
    throw new Error(`Plain withdrawal relayer tip ${relayerTip} exceeds the amount after the fee ${netAmount}.`);
  }
}

/** The tokens the executor keeps after it pays the withdrawal fee, which is at most the executor amount. */
export function plainWithdrawalNetAmount(amount: bigint, proverTip: bigint, withdrawalFee: bigint): bigint {
  const executorAmount = amount - proverTip;
  return withdrawalFee < executorAmount ? executorAmount - withdrawalFee : 0n;
}

function assertPayloadLength(payload: Buffer, bytes: number, label: string): void {
  if (payload.length !== bytes) {
    throw new Error(`${label} payload must contain exactly ${bytes} bytes.`);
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

/** Executor the portal hands a verified refund to, plus the payloads it runs. */
export interface PlainExecutorCall {
  executor: EthAddress;
  userPayload: Buffer;
  relayerPayload: Buffer;
}

/**
 * Build the executor call that routes a refund through the canonical plain withdrawal executor: the
 * executor pays `relayerTip` to the relayer-named `tipRecipient` and the remainder to `recipient`.
 */
export function buildPlainExecutorCall(args: {
  executor: EthAddress;
  recipient: EthAddress;
  relayerTip?: bigint;
  tipRecipient?: EthAddress;
}): PlainExecutorCall {
  const relayerTip = args.relayerTip ?? 0n;
  const userPayload = encodePlainWithdrawalPayload({ recipient: args.recipient, relayerTip });
  const relayerPayload = encodePlainRelayerPayload({ tipRecipient: args.tipRecipient ?? EthAddress.ZERO });
  return { executor: args.executor, userPayload, relayerPayload };
}
