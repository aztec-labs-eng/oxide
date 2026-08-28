import { Fr } from '@aztec/aztec.js/fields';
import type { Tx } from '@aztec/stdlib/tx';

import { encodeWithdrawalPayload } from '@oxide/oxide-lib/withdrawal_payload.js';

import { describe, expect, it } from '@jest/globals';

import { extractWithdrawalPayloads, withdrawalPayloadEventSelector } from './withdrawal_payload_broadcast.js';

const PAYLOAD = Buffer.from('withdrawal payload', 'utf8');

async function payloadTx(contentHash = Fr.random()): Promise<Tx> {
  const selector = await withdrawalPayloadEventSelector();
  const encoded = encodeWithdrawalPayload(PAYLOAD);
  return {
    publicFunctionCalldata: [
      {
        values: [
          selector.toField(),
          contentHash,
          new Fr(encoded.payloadType),
          new Fr(encoded.bytesLen),
          ...encoded.fields,
        ],
      },
    ],
  } as unknown as Tx;
}

describe('withdrawal payload broadcast extraction', () => {
  it('decodes exact payload bytes and their hash', async () => {
    const contentHash = Fr.random();
    const payloads = extractWithdrawalPayloads(await payloadTx(contentHash), await withdrawalPayloadEventSelector());

    expect(payloads).toHaveLength(1);
    expect(payloads[0].contentHash.equals(contentHash)).toBe(true);
    expect(payloads[0].payload.equals(PAYLOAD)).toBe(true);
    expect(payloads[0].payloadHash.equals(encodeWithdrawalPayload(PAYLOAD).userPayloadHash)).toBe(true);
  });

  it('rejects malformed field counts and non-canonical field bytes', async () => {
    const selector = await withdrawalPayloadEventSelector();
    const encoded = encodeWithdrawalPayload(PAYLOAD);
    const malformedLength = {
      publicFunctionCalldata: [{ values: [selector.toField(), Fr.random(), new Fr(1), new Fr(PAYLOAD.length)] }],
    } as unknown as Tx;
    const nonCanonical = {
      publicFunctionCalldata: [
        {
          values: [
            selector.toField(),
            Fr.random(),
            new Fr(encoded.payloadType),
            new Fr(encoded.bytesLen),
            Fr.fromBuffer(Buffer.from(`01${'00'.repeat(31)}`, 'hex')),
            ...encoded.fields.slice(1),
          ],
        },
      ],
    } as unknown as Tx;

    expect(extractWithdrawalPayloads(malformedLength, selector)).toEqual([]);
    expect(extractWithdrawalPayloads(nonCanonical, selector)).toEqual([]);
  });
});
