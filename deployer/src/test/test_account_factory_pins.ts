import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type AccountFactoryPins, requirePlanMatchesPins } from '../resolver/account_factory_pins.js';

const pins: AccountFactoryPins = {
  chainId: 11155111,
  mixer: 'oxide/dev/acc-v6',
  salt: `0x${'1'.repeat(64)}`,
  initcodeHash: `0x${'2'.repeat(64)}`,
  factory: `0x${'3'.repeat(40)}`,
  implementation: `0x${'4'.repeat(40)}`,
  accountFactoryCodeHash: `0x${'5'.repeat(64)}`,
  accountImplementationCodeHash: `0x${'6'.repeat(64)}`,
};
const resource = {
  id: 'contract:accountFactory',
  action: 'deploy',
  address: pins.factory,
  salt: pins.salt,
  initcodeHash: pins.initcodeHash,
  expectedCodeHash: pins.accountFactoryCodeHash,
  creationProofMode: 'pinned-runtime',
  createdCode: [
    {
      getter: 'implementation',
      createNonce: 1,
      address: pins.implementation,
      codeHash: pins.accountImplementationCodeHash,
    },
  ],
};
const plan = (value: object) => ({ resources: [{ id: 'contract:nameRegistry' }, value] });

test('accounts plan must deploy the account factory with the computed pins', () => {
  requirePlanMatchesPins(plan(resource), pins);
  assert.throws(
    () => requirePlanMatchesPins(plan({ ...resource, expectedCodeHash: `0x${'7'.repeat(64)}` }), pins),
    /differs from the computed account factory pins/,
  );
  assert.throws(
    () => requirePlanMatchesPins(plan({ ...resource, createdCode: [] }), pins),
    /differs from the computed account factory pins/,
  );
  assert.throws(
    () => requirePlanMatchesPins(plan({ ...resource, address: `0x${'8'.repeat(40)}` }), pins),
    /places the account factory elsewhere/,
  );
});

test('a reused account factory must still be at the computed address', () => {
  const reused = { id: resource.id, action: 'reuse', address: pins.factory };
  requirePlanMatchesPins(plan(reused), pins);
  assert.throws(
    () => requirePlanMatchesPins(plan({ ...reused, address: `0x${'8'.repeat(40)}` }), pins),
    /places the account factory elsewhere/,
  );
});
