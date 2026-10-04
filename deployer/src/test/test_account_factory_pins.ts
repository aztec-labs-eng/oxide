import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';
import {
  type AccountFactoryPins,
  computeAccountFactoryPins,
  requirePlanMatchesPins,
} from '../resolver/account_factory_pins.js';

const artifact = path.join(
  root,
  'dist/l1_name_registration/artifacts/OxideAccountFactory.sol/OxideAccountFactory.json',
);

test('computed account factory pins reproduce the local overlay pins', async t => {
  if (!existsSync(artifact) || spawnSync('anvil', ['--version']).error) {
    t.skip('needs the name-registration build and Anvil');
    return;
  }
  const overlay = readFileSync(path.join(root, 'etherplan/name-registration/main.local.ethpvars'), 'utf8');
  const pinned = (name: string) => new RegExp(`^${name} = "(0x[0-9a-f]{64})"$`, 'm').exec(overlay)![1];
  const pins = await computeAccountFactoryPins(31337, 'ns-local-001');
  assert.equal(pins.accountFactoryCodeHash, pinned('accountFactoryCodeHash'));
  assert.equal(pins.accountImplementationCodeHash, pinned('accountImplementationCodeHash'));
});

const pins: AccountFactoryPins = {
  chainId: 11155111,
  mixer: 'oxide/dev/ns-v6',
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

test('name-registration plan must deploy the account factory with the computed pins', () => {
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
