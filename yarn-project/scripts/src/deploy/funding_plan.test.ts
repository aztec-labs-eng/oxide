import { describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import { type FundingRequirement, feeAssetInventory, planFunding } from './funding_plan.js';

const A = '0x1111111111111111111111111111111111111111' as Address;
const B = '0x2222222222222222222222222222222222222222' as Address;
const TOKEN = '0x3333333333333333333333333333333333333333' as Address;

function native(overrides: Partial<FundingRequirement> = {}): FundingRequirement {
  return {
    role: 'role-a',
    address: A,
    asset: { kind: 'native', symbol: 'ETH', decimals: 18 },
    minimum: 10n,
    target: 20n,
    current: 0n,
    reason: 'gas',
    ...overrides,
  };
}

describe('planFunding', () => {
  it('produces the fresh-run 700/100 fee-asset inventory from current defaults', () => {
    expect(
      feeAssetInventory({ operatorBridge: 100n, resolverBridge: 100n, broadcasterBridge: 100n, pool: 500n }),
    ).toEqual({
      protocolDeployer: 700n,
      resolverDeployer: 100n,
    });
  });

  it('drops completed live requirements instead of refilling the fresh-run maximum', () => {
    expect(feeAssetInventory({ operatorBridge: 0n, resolverBridge: 100n, broadcasterBridge: 0n, pool: 0n })).toEqual({
      protocolDeployer: 100n,
      resolverDeployer: 0n,
    });
  });

  it('refills to target only after crossing the lower threshold', () => {
    const plan = planFunding([native({ current: 9n }), native({ role: 'role-b', address: B, current: 10n })]);
    expect(plan.lines.map(line => line.shortfall)).toEqual([11n, 0n]);
    expect(plan.nativeTransferTotal).toBe(11n);
  });

  it('can deliberately top every balance below its target up to that target', () => {
    const plan = planFunding(
      [native({ current: 9n }), native({ role: 'role-b', address: B, current: 10n })],
      { fundToTarget: true },
    );
    expect(plan.lines.map(line => line.shortfall)).toEqual([11n, 10n]);
    expect(plan.nativeTransferTotal).toBe(21n);
  });

  it('does not transfer when force-to-target finds a balance already at target', () => {
    const plan = planFunding([native({ current: 20n })], { fundToTarget: true });
    expect(plan.lines[0].shortfall).toBe(0n);
    expect(plan.transfers).toEqual([]);
  });

  it('aggregates ERC20 transfer totals by token', () => {
    const asset = { kind: 'erc20' as const, address: TOKEN, symbol: 'FEE', decimals: 18 };
    const plan = planFunding([
      native({ asset, minimum: 700n, target: 700n, current: 100n }),
      native({ role: 'role-b', address: B, asset, minimum: 100n, target: 100n, current: 25n }),
    ]);
    expect(plan.erc20TransferTotals.get(TOKEN)).toBe(675n);
  });

  it('rejects duplicate address/asset requirements before money can move', () => {
    expect(() => planFunding([native(), native({ role: 'same-address' })])).toThrow(/duplicate funding requirement/);
  });

  it('rejects a target below its trigger', () => {
    expect(() => planFunding([native({ minimum: 20n, target: 10n })])).toThrow(/minimum <= target/);
  });
});
