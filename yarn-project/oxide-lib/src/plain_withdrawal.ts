import { EthAddress } from '@aztec/foundation/eth-address';

import { type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

const USER_PAYLOAD_PARAMETERS = [
  { type: 'address' },
  { type: 'uint256' },
  { type: 'address' },
  { type: 'uint256' },
] as const;
const RELAYER_PAYLOAD_PARAMETERS = [{ type: 'address' }, { type: 'address' }] as const;
const USER_PAYLOAD_BYTES = 128;
const RELAYER_PAYLOAD_BYTES = 64;

/** The plain executor's user payload: `(recipient, relayerTip, fpcBeneficiary, fpcCut)`. The executor pays the tip
 *  and the cut out of the amount it receives and sends the rest to `recipient`. */
export interface PlainWithdrawalPayload {
  recipient: EthAddress;
  relayerTip: bigint;
  /** Who receives `fpcCut`. Must be non-zero when `fpcCut` is. */
  fpcBeneficiary: EthAddress;
  fpcCut: bigint;
}

export interface PlainRelayerPayload {
  tipRecipient: EthAddress;
  withdrawalSubsidy: EthAddress;
}

export function encodePlainWithdrawalPayload(payload: PlainWithdrawalPayload): Buffer {
  assertPlainWithdrawalRecipient(payload.recipient);
  assertPlainWithdrawalFpcBeneficiary(payload);
  return Buffer.from(
    encodeAbiParameters(USER_PAYLOAD_PARAMETERS, [
      payload.recipient.toString() as Hex,
      payload.relayerTip,
      payload.fpcBeneficiary.toString() as Hex,
      payload.fpcCut,
    ]).slice(2),
    'hex',
  );
}

export function decodePlainWithdrawalPayload(payload: Buffer): PlainWithdrawalPayload {
  assertPayloadLength(payload, USER_PAYLOAD_BYTES, 'Plain withdrawal user');
  assertCanonicalAddressWord(payload, 0, 'Plain withdrawal recipient');
  assertCanonicalAddressWord(payload, 64, 'Plain withdrawal FPC beneficiary');
  const [recipient, relayerTip, fpcBeneficiary, fpcCut] = decodeAbiParameters(
    USER_PAYLOAD_PARAMETERS,
    `0x${payload.toString('hex')}`,
  );
  const decoded = {
    recipient: EthAddress.fromString(recipient),
    relayerTip,
    fpcBeneficiary: EthAddress.fromString(fpcBeneficiary),
    fpcCut,
  };
  assertPlainWithdrawalRecipient(decoded.recipient);
  assertPlainWithdrawalFpcBeneficiary(decoded);
  return decoded;
}

export function encodePlainRelayerPayload(payload: PlainRelayerPayload): Buffer {
  return Buffer.from(
    encodeAbiParameters(RELAYER_PAYLOAD_PARAMETERS, [
      payload.tipRecipient.toString() as Hex,
      payload.withdrawalSubsidy.toString() as Hex,
    ]).slice(2),
    'hex',
  );
}

export function decodePlainRelayerPayload(payload: Buffer): PlainRelayerPayload {
  assertPayloadLength(payload, RELAYER_PAYLOAD_BYTES, 'Plain withdrawal relayer');
  assertCanonicalAddressWord(payload, 0, 'Plain withdrawal tip recipient');
  assertCanonicalAddressWord(payload, 32, 'Plain withdrawal subsidy');
  const [tipRecipient, withdrawalSubsidy] = decodeAbiParameters(
    RELAYER_PAYLOAD_PARAMETERS,
    `0x${payload.toString('hex')}`,
  );
  return {
    tipRecipient: EthAddress.fromString(tipRecipient),
    withdrawalSubsidy: EthAddress.fromString(withdrawalSubsidy),
  };
}

/** The executor pays `relayerTip` and then `fpcCut` out of `amount - proverTip`. A payload that asks for more reverts
 *  on L1, and the L2 to L1 message is fixed by then, so this check runs before the withdraw is sent. */
export function assertPlainWithdrawalTip(amount: bigint, proverTip: bigint, payload: PlainWithdrawalPayload): void {
  if (proverTip > amount) {
    throw new Error('Withdrawal prover tip exceeds the withdrawal amount.');
  }
  const executorAmount = amount - proverTip;
  if (payload.relayerTip > executorAmount) {
    throw new Error(`Plain withdrawal relayer tip ${payload.relayerTip} exceeds executor amount ${executorAmount}.`);
  }
  const afterTip = executorAmount - payload.relayerTip;
  if (payload.fpcCut > afterTip) {
    throw new Error(`Plain withdrawal FPC cut ${payload.fpcCut} exceeds the ${afterTip} left after the relayer tip.`);
  }
}

function assertPayloadLength(payload: Buffer, expected: number, label: string): void {
  if (payload.length !== expected) {
    throw new Error(`${label} payload must contain exactly ${expected} bytes.`);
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

function assertPlainWithdrawalFpcBeneficiary(payload: Pick<PlainWithdrawalPayload, 'fpcBeneficiary' | 'fpcCut'>): void {
  if (payload.fpcCut > 0n && payload.fpcBeneficiary.equals(EthAddress.ZERO)) {
    throw new Error('Plain withdrawal FPC cut needs a non-zero beneficiary.');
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
 * executor pays `relayerTip` to the relayer-named `tipRecipient` and the remainder to `recipient`. A refund pays no
 * FPC cut, so the payload always carries a zero cut and a zero beneficiary.
 */
export function buildPlainExecutorCall(args: {
  executor: EthAddress;
  recipient: EthAddress;
  relayerTip?: bigint;
  tipRecipient?: EthAddress;
  withdrawalSubsidy?: EthAddress;
}): PlainExecutorCall {
  const userPayload = encodePlainWithdrawalPayload({
    recipient: args.recipient,
    relayerTip: args.relayerTip ?? 0n,
    fpcBeneficiary: EthAddress.ZERO,
    fpcCut: 0n,
  });
  const relayerPayload = encodePlainRelayerPayload({
    tipRecipient: args.tipRecipient ?? EthAddress.ZERO,
    withdrawalSubsidy: args.withdrawalSubsidy ?? EthAddress.ZERO,
  });
  return { executor: args.executor, userPayload, relayerPayload };
}
