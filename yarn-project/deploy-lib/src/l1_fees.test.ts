import { mainnet } from 'viem/chains';

import { l1PriorityFeeGweiOverride, l1PriorityFeeWei, withL1PriorityFee } from './l1_fees.js';

describe('l1 priority fee floor', () => {
  const saved = process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    } else {
      process.env.OXIDE_L1_PRIORITY_FEE_GWEI = saved;
    }
  });

  it('defaults to 0.01 gwei', () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    expect(l1PriorityFeeWei()).toBe(10_000_000n);
  });

  it('honors a decimal gwei override', () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '0.25';
    expect(l1PriorityFeeWei()).toBe(250_000_000n);
  });

  it('rejects a non-numeric override', () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = 'fast';
    expect(() => l1PriorityFeeWei()).toThrow(/decimal gwei/);
  });

  it('rejects a zero override', () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '0';
    expect(() => l1PriorityFeeWei()).toThrow('OXIDE_L1_PRIORITY_FEE_GWEI must be greater than zero');
  });

  it('reports no override when the variable is unset or blank', () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    expect(l1PriorityFeeGweiOverride()).toBeUndefined();
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '  ';
    expect(l1PriorityFeeGweiOverride()).toBeUndefined();
  });

  it('reports the trimmed override once it passes the guards', () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = ' 0.05 ';
    expect(l1PriorityFeeGweiOverride()).toBe('0.05');
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '0.0';
    expect(() => l1PriorityFeeGweiOverride()).toThrow('OXIDE_L1_PRIORITY_FEE_GWEI must be greater than zero');
  });

  it('pins the chain default priority fee', () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    expect(withL1PriorityFee(mainnet).fees?.defaultPriorityFee).toBe(10_000_000n);
  });
});
