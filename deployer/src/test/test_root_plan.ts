import type { Plan } from 'etherplan';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { requireRootPlan } from '../deployment/check_root_plan.js';

const address = (digit: string) => `0x${digit.repeat(40)}`;

// A plan of one module instance with one contract, and the root inputs in which the unit has a revision or not.
function fixture(module: 'bridgeFactory' | 'portal' | 'bridge', previous: unknown, action = 'deploy') {
  const key = module === 'bridgeFactory' ? undefined : 'dai';
  const name = { bridgeFactory: 'teeRegistry', portal: 'portal', bridge: 'firstProverProofSubmitter' }[module];
  const id = `contract:${module}${key ? `[${key}]` : ''}.${name}`;
  const plan = {
    resources: [{ id, kind: 'contract', address: address('1'), action }],
    modules: { instances: [{ path: key ? [module, { key }] : [module], resources: { contract: { [name]: id } } }] },
  } as unknown as Plan;
  const inputs = { bridgeFactory: { previous: module === 'bridgeFactory' ? previous : null }, bridges: { dai: { previous } } };
  return { plan, inputs };
}

test('a bridge factory and a Portal with a revision keep their contracts, and new ones can deploy', () => {
  for (const [module, message] of [
    ['bridgeFactory', /contract:teeRegistry would deploy; every bridge factory value is fixed/],
    ['portal', /portal\[dai\]: contract:portal would deploy; the Portal is fixed for this bridge/],
  ] as const) {
    const fresh = fixture(module, null);
    assert.doesNotThrow(() => requireRootPlan(fresh.plan, fresh.inputs));
    const retained = fixture(module, { sha256: 'published' });
    assert.throws(() => requireRootPlan(retained.plan, retained.inputs), message);
    const reused = fixture(module, { sha256: 'published' }, 'reuse');
    assert.doesNotThrow(() => requireRootPlan(reused.plan, reused.inputs));
  }
});

test('the periphery of a bridge with a revision can change', () => {
  const { plan, inputs } = fixture('bridge', { sha256: 'published' });
  assert.doesNotThrow(() => requireRootPlan(plan, inputs));
});

test('a plan with two contracts at one address is refused', () => {
  const { plan, inputs } = fixture('bridge', null);
  plan.resources.push({ ...plan.resources[0]!, id: 'contract:other' } as Plan['resources'][number]);
  assert.throws(() => requireRootPlan(plan, inputs), /the plan has duplicate contract addresses/);
});

test('a retirement keeps to the units that stay in the root', () => {
  const { plan, inputs } = fixture('bridge', { sha256: 'published' });
  const retire = (id: string) => ({ id, kind: 'contract', address: address('2'), action: 'retire' });
  const withRetirements = (ids: string[]) =>
    ({ ...plan, formatVersion: 3, retirements: ids.map(retire) }) as unknown as Plan;
  assert.doesNotThrow(() => requireRootPlan(withRetirements(['contract:bridge[dai].proverSubsidy']), inputs));
  assert.throws(
    () => requireRootPlan(withRetirements(['contract:portal[susds].portal']), inputs),
    /contract:portal\[susds\]\.portal would retire with its unit; a unit cannot leave the root/,
  );
});
