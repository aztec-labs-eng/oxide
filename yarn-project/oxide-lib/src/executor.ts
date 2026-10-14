import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

const RELAYER_PAYLOAD_PARAMETERS = [{ type: 'address' }] as const;
const RELAYER_PAYLOAD_BYTES = 32;

/** Shared relayer input for withdrawal executors: the address that receives the relayer tip. */
export interface ExecutorRelayerPayload {
  tipRecipient: EthAddress;
}

export function encodeExecutorRelayerPayload(payload: ExecutorRelayerPayload): Buffer {
  return Buffer.from(
    encodeAbiParameters(RELAYER_PAYLOAD_PARAMETERS, [payload.tipRecipient.toString() as Hex]).slice(2),
    'hex',
  );
}

export function decodeExecutorRelayerPayload(payload: Buffer): ExecutorRelayerPayload {
  if (payload.length !== RELAYER_PAYLOAD_BYTES) {
    throw new Error(`Executor relayer payload must contain exactly ${RELAYER_PAYLOAD_BYTES} bytes.`);
  }
  if (payload.subarray(0, 12).some(byte => byte !== 0)) {
    throw new Error('Executor relayer payload address has non-zero padding.');
  }
  const [tipRecipient] = decodeAbiParameters(RELAYER_PAYLOAD_PARAMETERS, `0x${payload.toString('hex')}`);
  return { tipRecipient: EthAddress.fromString(tipRecipient) };
}
