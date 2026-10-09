import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { getUserPayloadHash, getWithdrawContentHash } from './content_hash.js';
import type { K1NoteSignature, OutboxWithdrawal } from './types.js';

/**
 * What `OxidePortal.withdraw` needs, other than chain witnesses. The initiation tx commits to these values only by
 * hash, so two encodings carry them:
 * - a finalization request (`withdrawal_finalization_request.ts`): public and complete, for relayers and provers;
 * - recovery data (`withdrawal_recovery_data.ts`): encrypted to the owner, a fallback for when no relayer finalizes.
 */
export interface WithdrawalFinalizationData {
  executor: EthAddress;
  amount: bigint;
  proverTip: bigint;
  randomness: Fr;
  /** The initial TEE signature. */
  signature: K1NoteSignature;
  userPayload: Buffer;
}

/** Version (u8), withdrawal index (u8), and body length (u16). Both encodings start with it. */
export const WITHDRAWAL_HEADER_BYTES = 4;
const HEADER_VERSION = 1;

export function toOutboxWithdrawal(data: WithdrawalFinalizationData): OutboxWithdrawal {
  return {
    executor: data.executor,
    userPayloadHash: getUserPayloadHash(data.userPayload),
    amount: data.amount,
    proverTip: data.proverTip,
    randomness: data.randomness,
  };
}

export function getFinalizationDataContentHash(data: WithdrawalFinalizationData): Fr {
  const w = toOutboxWithdrawal(data);
  return getWithdrawContentHash(w.executor, w.userPayloadHash, w.amount, w.proverTip, w.randomness);
}

/** Fixed-width integers keep the encoded size unchanged when the TEE supplies randomness and a signature. */
export function encodeFinalizationData(data: WithdrawalFinalizationData): Buffer {
  assertFinalizationDataValues(data);
  const { sLo, sHi, rLo, rHi } = data.signature;
  return Buffer.concat([
    data.executor.toBuffer(),
    uint128(data.amount),
    uint128(data.proverTip),
    data.randomness.toBuffer(),
    ...[sLo, sHi, rLo, rHi].map(half => uint128(half.toBigInt())),
    sizedBytes(data.userPayload),
  ]);
}

export function readFinalizationData(reader: BufferReader): WithdrawalFinalizationData {
  const data = {
    executor: EthAddress.fromBuffer(reader.readBytes(20)),
    amount: reader.readUInt128(),
    proverTip: reader.readUInt128(),
    randomness: Fr.fromBuffer(reader.readBytes(32)),
    signature: {
      sLo: new Fr(reader.readUInt128()),
      sHi: new Fr(reader.readUInt128()),
      rLo: new Fr(reader.readUInt128()),
      rHi: new Fr(reader.readUInt128()),
    },
    userPayload: reader.readBytes(reader.readUInt16()),
  };
  assertFinalizationDataValues(data);
  return data;
}

/** Length-prefixed bytes, at most 65535. */
export function sizedBytes(bytes: Buffer): Buffer {
  if (bytes.length > 0xffff) {
    throw new Error('Withdrawal data must fit in 65535 bytes.');
  }
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

export function withWithdrawalHeader(withdrawalIndex: number, body: Buffer): Buffer {
  if (!Number.isInteger(withdrawalIndex) || withdrawalIndex < 0 || withdrawalIndex > 255) {
    throw new Error('Withdrawal index must fit in one byte.');
  }
  if (body.length > 0xffff) {
    throw new Error('Withdrawal body must fit in 65535 bytes.');
  }
  const header = Buffer.from([HEADER_VERSION, withdrawalIndex, 0, 0]);
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

export function readWithdrawalHeader(bytes: Buffer): { withdrawalIndex: number; bodyLength: number } {
  const reader = new BufferReader(bytes);
  if (reader.readUInt8() !== HEADER_VERSION) {
    throw new Error('Unsupported withdrawal encoding version.');
  }
  return { withdrawalIndex: reader.readUInt8(), bodyLength: reader.readUInt16() };
}

/** Split header-prefixed bytes into the withdrawal index and the body. Throws unless the body has the header length. */
export function parseWithdrawalHeader(bytes: Buffer): { withdrawalIndex: number; body: Buffer } {
  const { withdrawalIndex, bodyLength } = readWithdrawalHeader(bytes);
  const body = bytes.subarray(WITHDRAWAL_HEADER_BYTES);
  if (body.length !== bodyLength) {
    throw new Error(`Withdrawal body length ${body.length} does not match header length ${bodyLength}.`);
  }
  return { withdrawalIndex, body };
}

function assertFinalizationDataValues(data: WithdrawalFinalizationData): void {
  if (data.executor.equals(EthAddress.ZERO)) {
    throw new Error('Withdrawal executor must not be zero.');
  }
  if (data.proverTip < 0n || data.proverTip > data.amount) {
    throw new Error('Withdrawal prover tip exceeds the amount.');
  }
}

function uint128(value: bigint): Buffer {
  if (value < 0n || value >= 1n << 128n) {
    throw new Error('Withdrawal integer must fit in 128 bits.');
  }
  return new Fr(value).toBuffer().subarray(16);
}
