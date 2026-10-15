import assert from 'node:assert/strict';
import { test } from 'node:test';

import { registrarFunding } from '../tee/registrar_funding.js';
import { dev } from './fixtures.js';

const ether = (value: number) => BigInt(value * 1e6) * 10n ** 12n;

test('a test chain keeps the registrar amounts fleets were funded with before', () => {
  assert.deepEqual(registrarFunding(dev.chain.chainId), {
    l1: { minimumWei: ether(0.2), targetWei: ether(0.5) },
    l2: { minimum: ether(10), amount: ether(100) },
  });
});

test('mainnet has its own registrar amounts, which the top-ups accept', () => {
  const mainnet = registrarFunding(1);
  assert.notDeepEqual(mainnet, registrarFunding(dev.chain.chainId));
  assert.deepEqual(mainnet, {
    l1: { minimumWei: ether(0.01), targetWei: ether(0.02) },
    l2: { minimum: ether(5), amount: ether(10) },
  });
  for (const { l1, l2 } of [mainnet, registrarFunding(dev.chain.chainId)]) {
    assert.ok(l1.minimumWei <= l1.targetWei, 'topUpAmount needs minimum <= target');
    assert.ok(l2.amount > l2.minimum, 'fund_l2_account needs amount > minimum');
  }
});
