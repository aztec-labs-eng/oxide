import assert from 'node:assert/strict';
import { test } from 'node:test';

import { topUpAmount } from '../lib/operations_funder.js';
import { registrarFunding } from '../tee/registrar_funding.js';
import { dev } from './fixtures.js';

const ether = (value: number) => BigInt(value * 1e6) * 10n ** 12n;

test('a test chain keeps the registrar amounts fleets were funded with before', () => {
  assert.deepEqual(registrarFunding(dev.chain.chainId), {
    l1: { minimumWei: ether(0.2), targetWei: ether(0.5) },
  });
});

test('mainnet has its own registrar amounts, which the top-ups accept', () => {
  const mainnet = registrarFunding(1);
  assert.notDeepEqual(mainnet, registrarFunding(dev.chain.chainId));
  assert.deepEqual(mainnet, {
    l1: { minimumWei: ether(0.035), targetWei: ether(0.05) },
  });
  const { minimumWei, targetWei } = mainnet.l1;
  assert.equal(topUpAmount(ether(0.02), minimumWei, targetWei), ether(0.03));
  assert.equal(topUpAmount(minimumWei, minimumWei, targetWei), 0n);
  assert.equal(topUpAmount(targetWei, minimumWei, targetWei), 0n);
  for (const { l1 } of [mainnet, registrarFunding(dev.chain.chainId)]) {
    assert.ok(l1.minimumWei <= l1.targetWei, 'topUpAmount needs minimum <= target');
  }
});
