import { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, it } from '@jest/globals';

import { buildRefundOperation } from './refund_operation.js';

describe('buildRefundOperation', () => {
  const portal = EthAddress.random();
  const payoutToken = EthAddress.random();

  it('targets the withdrawal subsidy, which forwards the refund to the portal', () => {
    const withdrawalSubsidy = EthAddress.random();
    const operation = buildRefundOperation({ portal, withdrawalSubsidy, payoutToken }, '0xabcd');
    expect(operation.target.equals(withdrawalSubsidy)).toBe(true);
    expect(operation.payoutToken.equals(payoutToken)).toBe(true);
    expect(operation.calldata).toEqual(Buffer.from('abcd', 'hex'));
    expect(operation.condition).toEqual(L1OperationCondition.immediate());
  });

  it('targets the portal without a withdrawal subsidy', () => {
    expect(buildRefundOperation({ portal, payoutToken }, '0x').target.equals(portal)).toBe(true);
  });
});
