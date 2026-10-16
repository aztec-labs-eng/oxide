import assert from 'node:assert/strict';
import { test } from 'node:test';

import { servingRelayer, type ServingEntry } from '../composer/serving_relayer.js';
import { relayerUnit } from '../relayer/relayer_record.js';
import { hex, l2, memoryStore, portal, seed, type TestCatalog } from './fixtures.js';

const token = seed.underlyingAddress;
const entry: ServingEntry = { deploymentId: 'dep-v7', portal, rollupVersion: l2.rollupVersion, token };
const release = { label: entry.deploymentId, portal, rollupVersion: l2.rollupVersion, token,
  withdrawalProtocol: 'l1-operation' };

// A schema 5 deployment of one flat release: its Portal fields move into its one bridge.
const bridgeFields = ['portal', 'token', 'l2Token', 'underlying', 'proverSubsidy', 'plainWithdrawalExecutor', 'fpcFunder'];
const deployment = (value: unknown) => {
  const entry = value as Record<string, unknown>;
  return {
    ...Object.fromEntries(Object.entries(entry).filter(([key]) => !bridgeFields.includes(key))),
    bridges: [Object.fromEntries(Object.entries(entry).filter(([key]) => bridgeFields.includes(key)))],
  };
};
const manifest = (entries: unknown[]) => ({ schemaVersion: '5', deployments: entries.map(deployment) });

function addRelayer(store: TestCatalog, id: string, values: Record<string, unknown> = {}) {
  const base = {
    requires: {}, l1ChainId: 11155111, majorVersion: '1', manifestUrl: `https://${id}.example/releases.json`,
    portal, rollupVersion: l2.rollupVersion, policy: {}, image: {}, foundation: {}, runtime: {}, ...values,
  };
  return store.addRecord(relayerUnit, id, { ...base, stage: 'verified',
    signerAddress: hex('a', 40), readiness: { ready: true }, servedPortals: [portal], ...values });
}

test('serving relayer discovery selects policy matches and preserves the verified snapshot', async () => {
  const store = memoryStore();
  assert.equal(await servingRelayer(store, entry), null);
  const ref = addRelayer(store, 'rly-a', { servedPortals: [] });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(manifest([release]))) as typeof fetch;
  try {
    assert.deepEqual(await servingRelayer(store, entry), { ref, inSnapshot: false });
    assert.equal(await servingRelayer(store, { ...entry, portal: hex('b', 40) }), null);
    assert.equal(await servingRelayer(store, { ...entry, rollupVersion: '42' }), null);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('a legacy verified receipt remains discoverable until its next deploy replaces it', async () => {
  const store = memoryStore();
  const deployedSha = 'f'.repeat(64);
  const ref = addRelayer(store, 'rly-legacy', {
    deployed: {
      path: `oxide-poc/dev/deployments/relayer/rly-legacy/${deployedSha}.json`,
      sha256: deployedSha,
    },
    readiness: { submission: true },
  });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(manifest([release]))) as typeof fetch;
  try {
    assert.deepEqual(await servingRelayer(store, entry), { ref, inSnapshot: true });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('list failure stops composition; a corrupt receipt or unreadable manifest does not hide another relayer', async () => {
  const store = memoryStore();
  assert.rejects(servingRelayer({ ...store, list: () => { throw new Error('catalog unavailable'); } }, entry),
    /catalog unavailable/);
  const bad = addRelayer(store, 'rly-a');
  store.overwrite(bad.path, Buffer.from('{}'));
  addRelayer(store, 'rly-b', { manifestUrl: 'https://bad.example/releases.json' });
  const good = addRelayer(store, 'rly-c');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async input => String(input).includes('bad.example')
    ? new Response('', { status: 500 }) : Response.json(manifest([release]))) as typeof fetch;
  try {
    assert.deepEqual(await servingRelayer(store, entry), { ref: good, inSnapshot: true });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('recorded policy and current releases both have to admit the Portal', async () => {
  const store = memoryStore();
  addRelayer(store, 'rly-a', { policy: { excludePortals: [portal] } });
  addRelayer(store, 'rly-b', { policy: { payoutTokens: [hex('b', 40)] } });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(manifest([release]))) as typeof fetch;
  try {
    assert.equal(await servingRelayer(store, entry), null);
    const allowed = addRelayer(store, 'rly-c', { policy: { payoutTokens: [token] } });
    assert.deepEqual(await servingRelayer(store, entry), { ref: allowed, inSnapshot: true });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('a relayer pinned to another Portal on the same L2 can serve this deployment', async () => {
  const store = memoryStore();
  const otherPortal = hex('d', 40);
  const ref = addRelayer(store, 'rly-other', { portal: otherPortal });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(manifest([
    release,
    { ...release, label: 'dep-other', portal: otherPortal },
  ]))) as typeof fetch;
  try {
    assert.deepEqual(await servingRelayer(store, entry), { ref, inSnapshot: true });
  } finally {
    globalThis.fetch = previousFetch;
  }
});
