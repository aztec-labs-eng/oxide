import type { ParsedSpec, PreparedResource, StateFile } from 'etherplan';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { retainedRootPins } from '../deployment/prepare_root_bindings.js';

type Saved = Record<string, Record<string, unknown>>;

const hash = (digit: string): `0x${string}` => `0x${digit.repeat(64)}`;
const chain = { id: 11155111, genesisHash: hash('a') };
const portal = (key: string, digit: string) => ({
  id: `contract:portal[${key}].portal`,
  kind: 'contract',
  address: `0x${digit.repeat(40)}`,
  createdBy: `call:portal[${key}].deployPortal`,
});
const dai = portal('dai', '1');
const susds = portal('susds', '2');
const resources = [dai, susds] as unknown as PreparedResource[];
const spec = {
  modules: {
    instances: [
      { path: ['portal', { key: 'dai' }], resources: { contract: { portal: dai.id } } },
      { path: ['portal', { key: 'susds' }], resources: { contract: { portal: susds.id } } },
      { path: ['bridge', { key: 'dai' }], resources: { contract: { firstProverProofSubmitter: 'contract:bridge[dai].firstProverProofSubmitter' } } },
    ],
  },
} as unknown as ParsedSpec;

// The completed root state of the two Portals, after `change`.
function state(change: (saved: Saved) => void = () => {}, of = chain): StateFile {
  const saved: Saved = {
    [dai.id]: { address: dai.address, salt: null, initcodeHash: null, codeHash: hash('5') },
    [susds.id]: { address: susds.address, salt: null, initcodeHash: null, codeHash: hash('6') },
  };
  change(saved);
  return { formatVersion: 1, chain: of, resources: saved } as unknown as StateFile;
}

test('a root whose Portals are all in the completed state takes their pins from that state', () => {
  assert.deepEqual(retainedRootPins(spec, resources, state(), chain), {
    bridges: { dai: { portalCodeHash: hash('5') }, susds: { portalCodeHash: hash('6') } },
  });
});

test('a root has no retained pins when the completed state has one Portal with another identity', () => {
  const other = `0x${'9'.repeat(40)}`;
  const changes: Record<string, (saved: Saved) => void> = {
    'a Portal that the state does not have': saved => delete saved[dai.id],
    'a Portal at another address': saved => (saved[susds.id]!.address = other),
    'a Portal without a code hash': saved => (saved[dai.id]!.codeHash = null),
  };
  for (const [name, change] of Object.entries(changes))
    assert.equal(retainedRootPins(spec, resources, state(change), chain), undefined, name);
  assert.equal(retainedRootPins(spec, resources, null, chain), undefined, 'no completed state');
  const elsewhere = state(undefined, { ...chain, genesisHash: hash('b') });
  assert.equal(retainedRootPins(spec, resources, elsewhere, chain), undefined, 'a state of another chain');
});
