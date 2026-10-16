import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { prepareRelayer } from '../relayer/prepare_relayer.js';
import { relayerUnit } from '../relayer/relayer_record.js';
import { addressList, parseReleases, pinnedRelease, selectReleases } from '../relayer/selection.js';
import { chain, fakeAws, hex, l2 } from './fixtures.js';

const a = hex('1', 40);
const b = hex('2', 40);
const tokenA = hex('3', 40);
const tokenB = hex('4', 40);
const entry = (label: string, portal: string, token: string, rollupVersion = l2.rollupVersion) =>
  ({ label, portal, token, rollupVersion, withdrawalProtocol: 'l1-operation' });

// A schema 5 deployment of one flat release: its Portal fields move into its one bridge.
const bridgeFields = ['portal', 'token', 'l2Token', 'underlying', 'proverSubsidy', 'plainWithdrawalExecutor', 'fpcFunder'];
const deployment = (value: unknown) => {
  const entry = value as Record<string, unknown>;
  return {
    ...Object.fromEntries(Object.entries(entry).filter(([key]) => !bridgeFields.includes(key))),
    bridges: [Object.fromEntries(Object.entries(entry).filter(([key]) => bridgeFields.includes(key)))],
  };
};
const releases = (...deployments: unknown[]) => ({ schemaVersion: '5', deployments: deployments.map(deployment) });

test('deployer selection follows the app policy on the pinned L2', () => {
  const entries = parseReleases(releases(entry('A', a, tokenA), entry('B', b, tokenB),
    entry('C', hex('5', 40), tokenA, '7'), { ...entry('D', hex('6', 40), tokenA), withdrawalProtocol: 'plain' }));
  const pinned = pinnedRelease(entries, a.toUpperCase().replace('0X', '0x'));
  assert.deepEqual(selectReleases(entries, pinned, {}).selected.map(e => e.label), ['A', 'B']);
  assert.deepEqual(selectReleases(entries, pinned, { payoutTokens: [tokenA] }).skipped.map(e => [e.entry.label, e.reason]),
    [['B', 'payout-token']]);
  assert.deepEqual(selectReleases(entries, pinned, { excludePortals: [a] }).skipped.map(e => [e.entry.label, e.reason]),
    [['A', 'excluded']]);
  assert.deepEqual(selectReleases(entries, pinned, { payoutTokens: [tokenA, tokenB] }).selected.map(e => e.label), ['A', 'B']);
  assert.deepEqual(addressList(`${tokenA},${tokenB}`, 'tokens'), [tokenA, tokenB]);
  // A Portal listed under two deployments gets one worker, and both must serve it the same way.
  const kept = parseReleases(releases(entry('A', a, tokenA), entry('E', a.toUpperCase().replace('0X', '0x'), tokenA)));
  assert.deepEqual(kept.map(e => e.label), ['A', 'E']);
  assert.deepEqual(selectReleases(kept, pinnedRelease(kept, a), {}).selected.map(e => e.label), ['A']);
  assert.throws(() => parseReleases(releases(entry('A', a, tokenA), entry('B', a, tokenB))),
    /Portal 0x[0-9a-f]+ has another token in B than in A/);
  assert.throws(() => pinnedRelease(entries, hex('f', 40)), /available: A:/);
});

test('relayer prepare accepts a legacy verified receipt as its existing anchor', async t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-prepare-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const catalog = fakeAws(work);
  const before = { ...process.env };
  const oldFetch = globalThis.fetch;
  t.after(() => { process.env = before; globalThis.fetch = oldFetch; });
  Object.assign(process.env, catalog.env, {
    TARGET_ENVIRONMENT: 'dev', RELAYER_ID: 'rly-v6', RELEASE_BUCKET: 'oxide-releases-dev-test',
    AWS_REGION: 'eu-west-2', RELAYER_STATE_BUCKET: 'oxide-relayer-tfstate-dev-test',
    RELAYER_PAYOUT_TOKENS: tokenA, RELAYER_EXCLUDE_PORTALS: b,
  });
  globalThis.fetch = async () => new Response(JSON.stringify(releases(entry('A', a, tokenA), entry('B', b, tokenB))), { status: 200 });
  const configFile = path.join(work, 'config.json');
  const out = path.join(work, 'out');
  await prepareRelayer([configFile, out, '1', a]);
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(config.portal, a);
  assert.equal(config.rollup_version, l2.rollupVersion);
  assert.equal(config.manifest_url, 'https://oxide.dev.zk.money/v1/dev/releases.json');
  assert.deepEqual(config.policy, { payoutTokens: [tokenA], excludePortals: [b] });
  assert.equal('receipts' in config, false);
  assert.equal('payout_token' in config, false);
  const deployedSha = 'f'.repeat(64);
  catalog.addRecord(relayerUnit, 'rly-v6', {
    stage: 'verified', requires: {}, l1ChainId: chain.chainId, majorVersion: '1',
    manifestUrl: config.manifest_url, portal: a, rollupVersion: l2.rollupVersion,
    policy: config.policy, image: {}, foundation: {}, runtime: {},
    deployed: { path: `oxide-poc/dev/deployments/relayer/rly-v6/${deployedSha}.json`, sha256: deployedSha },
    signerAddress: hex('a', 40), readiness: { submission: true }, servedPortals: [a],
  });
  globalThis.fetch = async () => new Response(JSON.stringify(releases(entry('A', a, tokenA, '7'))), { status: 200 });
  await assert.rejects(prepareRelayer([configFile, out, '2', a]), /manifest|rollup/i);
});
