import type { Plan } from 'etherplan';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { requireRootPlan } from '../deployment/check_root_plan.js';

const address = (digit: string) => `0x${digit.repeat(40)}`;
const hash = `0x${'1'.repeat(64)}`;
const pins = {
  factory: address('1'),
  implementation: address('2'),
  salt: hash,
  initcodeHash: hash,
  accountFactoryCodeHash: hash,
  accountImplementationCodeHash: hash,
};

function fixture(module: string, previous: unknown, action = 'deploy') {
  const name = module === 'accounts' ? 'accountFactory' : 'forwardingTable';
  const id = `contract:${module}[main].${name}`;
  const plan = {
    resources: [
      {
        id,
        kind: 'contract',
        address: pins.factory,
        action,
        observation: { stateComparison: { previousAddress: address('3') } },
        creationProofMode: 'pinned-runtime',
        salt: hash,
        initcodeHash: hash,
        expectedCodeHash: hash,
        createdCode: [{ getter: 'implementation', createNonce: 1, address: pins.implementation, codeHash: hash }],
      },
    ],
    modules: { instances: [{ path: [module, { key: 'main' }], resources: { contract: { [name]: id } } }] },
  } as unknown as Plan;
  const inputs = {
    bridgeFactory: {},
    bridges: {},
    accounts: { pins, selection: { previous } },
    forwardingTables: { main: { previous } },
  };
  return { plan, inputs };
}

for (const module of ['accounts', 'forwardingTable']) {
  test(`${module} can replace a role under a new unit ID and keeps permanent contracts within an existing ID`, () => {
    const fresh = fixture(module, null);
    assert.doesNotThrow(() => requireRootPlan(fresh.plan, fresh.inputs));
    for (const previous of [{ sha256: 'published' }, undefined]) {
      const retained = fixture(module, previous);
      assert.throws(() => requireRootPlan(retained.plan, retained.inputs), /would move/);
      const reused = fixture(module, previous, 'reuse');
      assert.doesNotThrow(() => requireRootPlan(reused.plan, reused.inputs));
    }
  });
}

test('a new accounts ID still requires its computed account factory address', () => {
  const { plan, inputs } = fixture('accounts', null);
  inputs.accounts.pins = { ...pins, factory: address('4') };
  assert.throws(() => requireRootPlan(plan, inputs), /places the account factory elsewhere/);
});
