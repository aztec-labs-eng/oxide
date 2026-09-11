import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import {
  L1_OPERATION_BROADCAST_TIERS,
  L1_OPERATION_CALLDATA_BYTES_PER_FIELD,
  MAX_L1_OPERATION_CALLDATA_BYTES,
  computeL1OperationId,
  decodeL1OperationCalldata,
  encodeL1OperationCalldata,
  extractL1Operations,
  l1OperationEventSelector,
} from './l1_operation_calldata.js';

const [TIER_2K, TIER_4K, TIER_16K, TIER_32K, , TIER_128K] = L1_OPERATION_BROADCAST_TIERS;

function patterned(len: number): Buffer {
  const calldata = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    calldata[i] = (i * 7 + 1) % 256;
  }
  return calldata;
}

describe('l1 operation calldata codec', () => {
  it.each([0, 1, 30, 31, 32, 100, 2_000, 4_000, 20_000, 40_000, 70_000, MAX_L1_OPERATION_CALLDATA_BYTES])(
    'round-trips %i bytes',
    len => {
      const calldata = patterned(len);
      const { tier, bytesLen, fields } = encodeL1OperationCalldata(calldata);
      expect(bytesLen).toBe(len);
      expect(fields.length).toBe(tier.fields);
      expect(decodeL1OperationCalldata(bytesLen, fields).equals(calldata)).toBe(true);
    },
  );

  it('dispatches to the smallest tier that fits', () => {
    const capacity = (tier: { fields: number }) => tier.fields * L1_OPERATION_CALLDATA_BYTES_PER_FIELD;
    expect(capacity(TIER_2K)).toBeGreaterThanOrEqual(2 * 1024);
    expect(capacity(TIER_4K)).toBeGreaterThanOrEqual(4 * 1024);
    expect(encodeL1OperationCalldata(Buffer.alloc(0)).tier).toBe(TIER_2K);
    expect(encodeL1OperationCalldata(Buffer.alloc(capacity(TIER_2K))).tier).toBe(TIER_2K);
    expect(encodeL1OperationCalldata(Buffer.alloc(capacity(TIER_2K) + 1)).tier).toBe(TIER_4K);
    expect(encodeL1OperationCalldata(Buffer.alloc(capacity(TIER_4K) + 1)).tier).toBe(TIER_16K);
    expect(encodeL1OperationCalldata(Buffer.alloc(capacity(TIER_16K) + 1)).tier).toBe(TIER_32K);
    expect(encodeL1OperationCalldata(Buffer.alloc(MAX_L1_OPERATION_CALLDATA_BYTES)).tier).toBe(TIER_128K);
  });

  it('round-trips through unpadded fields', () => {
    const calldata = Buffer.from('deadbeef00c0ffee', 'hex');
    const { bytesLen, fields } = encodeL1OperationCalldata(calldata);
    expect(decodeL1OperationCalldata(bytesLen, fields.slice(0, 1)).equals(calldata)).toBe(true);
  });

  it('rejects oversized calldata', () => {
    expect(() => encodeL1OperationCalldata(Buffer.alloc(MAX_L1_OPERATION_CALLDATA_BYTES + 1))).toThrow(/max/);
    expect(() => decodeL1OperationCalldata(MAX_L1_OPERATION_CALLDATA_BYTES + 1, [])).toThrow(/max/);
  });

  it('rejects a byte length longer than the provided fields', () => {
    expect(() => decodeL1OperationCalldata(32, encodeL1OperationCalldata(Buffer.alloc(1)).fields.slice(0, 1))).toThrow(
      /needs/,
    );
  });
});

describe('l1 operation broadcast decoder', () => {
  const target = EthAddress.random();
  const payoutToken = EthAddress.random();
  const calldata = Buffer.from('deadbeef00c0ffee', 'hex');

  function callValues(selector: FunctionSelector, operation = { target, payoutToken, calldata }): Fr[] {
    const { bytesLen, fields } = encodeL1OperationCalldata(operation.calldata);
    return [
      selector.toField(),
      operation.target.toField(),
      operation.payoutToken.toField(),
      new Fr(bytesLen),
      ...fields,
    ];
  }

  function txWith(...calls: Fr[][]): Tx {
    return { publicFunctionCalldata: calls.map(values => ({ values })) } as unknown as Tx;
  }

  it('recovers every operation the tx enqueued, whichever tier carried it', async () => {
    const selector = await l1OperationEventSelector();
    const large = { target, payoutToken, calldata: patterned(20_000) };
    const operations = extractL1Operations(txWith(callValues(selector), callValues(selector, large)), selector);
    expect(operations).toHaveLength(2);
    expect(operations[0].target.equals(target)).toBe(true);
    expect(operations[0].payoutToken.equals(payoutToken)).toBe(true);
    expect(operations[0].calldata.equals(calldata)).toBe(true);
    expect(operations[1].calldata.equals(large.calldata)).toBe(true);
  });

  it('skips calls of another selector, another length, or with a garbage byte length', async () => {
    const selector = await l1OperationEventSelector();
    const other = await FunctionSelector.fromSignature('sipa_broadcast_event()');
    const garbage = callValues(selector);
    garbage[3] = new Fr(MAX_L1_OPERATION_CALLDATA_BYTES);
    const tx = txWith(callValues(other), callValues(selector).slice(0, 10), garbage, callValues(selector));
    expect(extractL1Operations(tx, selector)).toHaveLength(1);
  });

  it('keys an operation by the packed content of its three fields', () => {
    const id = computeL1OperationId({ target, payoutToken, calldata });
    expect(id).toMatch(/^0x[0-9a-f]{64}$/);
    expect(computeL1OperationId({ target, payoutToken, calldata: Buffer.from(calldata) })).toBe(id);
    expect(computeL1OperationId({ target: payoutToken, payoutToken: target, calldata })).not.toBe(id);
    expect(computeL1OperationId({ target, payoutToken, calldata: Buffer.from('deadbeef', 'hex') })).not.toBe(id);
  });
});
