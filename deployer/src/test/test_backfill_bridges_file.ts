import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type ChainReader, backfillBridgeViews } from '../composer/backfill_bridges_file.js';
import { environmentChain } from '../lib/environment.js';
import { fakeAws, hex } from './fixtures.js';

type Json = Record<string, unknown>;

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const bucket = 'oxide-releases-dev-test';

// A chain with one owner and one code hash for every address, which records each read.
function chain(): ChainReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    owner: contract => (reads.push(`owner ${contract}`), hex('4', 40)),
    codeHash: at => (reads.push(`codehash ${at}`), hex('c', 64)),
  };
}

// An app release that the publisher wrote before the bridges file existed.
const appRelease = (deploymentId: string, label: string): Json => ({
  deploymentId,
  deploymentType: 'oxide-app',
  gitSha: 'a'.repeat(40),
  portalFactory: hex('6', 40),
  bridges: [
    { key: 'dai', bridgeId: 'brg-dai', underlying: hex('5', 40), portal: hex('1', 40), l2Token: hex('2', 64) },
    { key: 'susds', bridgeId: 'brg-susds', underlying: hex('7', 40), portal: hex('3', 40), l2Token: hex('8', 64) },
  ],
  features: { 'fea-sky': { project: 'sky' } },
  operationExecutor: hex('b', 40),
  withdrawalProtocol: 'l1-operation',
  nameRegistry: hex('d', 40),
  label,
  revisions: [],
});

// A backfilled earlier release: no Portal factory, and the fields that its bridges share on the deployment.
const legacyRelease: Json = {
  deploymentId: 'dep-legacy',
  deploymentType: 'oxide-app',
  chainId: '1',
  nameRegistry: hex('d', 40),
  label: 'dep-legacy',
  legacySource: { url: 'https://earlier.example/prod.v4.json', sha256: '0'.repeat(64) },
  bridges: [
    {
      token: hex('a', 40),
      portal: hex('1', 40),
      registrationController: hex('3', 40),
      swapEscrowFactory: hex('9', 40),
    },
    {
      bridgeId: 'brg-sky-v2',
      underlying: hex('5', 40),
      portal: hex('2', 40),
      portalOwner: hex('e', 40),
      skyEscrowFactory: hex('f', 40),
    },
  ],
};

test('a backfill reads the Portal owner and the code hashes that a published release lacks, and keeps the history', () => {
  const reader = chain();
  const revisions = [
    { updatedAt: 'zero', gitSha: 'sha-0', nameRegistry: hex('e', 40) },
    { updatedAt: 'one', gitSha: 'sha-1', bridges: [{ bridgeId: 'brg-dai', key: 'dai', l2Token: hex('9', 64) }] },
  ];
  const release = { ...appRelease('dep-v9', 'v1.0.0'), revisions };
  assert.deepEqual(backfillBridgeViews({ schemaVersion: '5', deployments: [release] }, reader), [
    {
      deploymentId: 'dep-v9',
      deploymentType: 'oxide-app',
      gitSha: 'a'.repeat(40),
      portalFactory: hex('6', 40),
      portalOwner: hex('4', 40),
      bridges: [
        {
          key: 'dai',
          bridgeId: 'brg-dai',
          underlying: hex('5', 40),
          underlyingCodeHash: hex('c', 64),
          portal: hex('1', 40),
          portalCodeHash: hex('c', 64),
          l2Token: hex('2', 64),
        },
        {
          key: 'susds',
          bridgeId: 'brg-susds',
          underlying: hex('7', 40),
          underlyingCodeHash: hex('c', 64),
          portal: hex('3', 40),
          portalCodeHash: hex('c', 64),
          l2Token: hex('8', 64),
        },
      ],
      label: 'v1.0.0',
      // The revision that changed only an app field is left out.
      revisions: [revisions[1]],
    },
  ]);
  // The owner is read once, for the deployment, and each bridge reads its own code hashes.
  assert.deepEqual(reader.reads, [
    `owner ${hex('6', 40)}`,
    `codehash ${hex('5', 40)}`,
    `codehash ${hex('1', 40)}`,
    `codehash ${hex('7', 40)}`,
    `codehash ${hex('3', 40)}`,
  ]);
});

test('a backfilled earlier release keeps the values it has and reads only what is missing', () => {
  const reader = chain();
  const [view] = backfillBridgeViews([legacyRelease], reader);
  assert.deepEqual(view, {
    deploymentId: 'dep-legacy',
    deploymentType: 'oxide-app',
    chainId: '1',
    label: 'dep-legacy',
    legacySource: legacyRelease.legacySource,
    bridges: [
      { token: hex('a', 40), portal: hex('1', 40), portalCodeHash: hex('c', 64) },
      {
        bridgeId: 'brg-sky-v2',
        underlying: hex('5', 40),
        underlyingCodeHash: hex('c', 64),
        portal: hex('2', 40),
        portalCodeHash: hex('c', 64),
        portalOwner: hex('e', 40),
      },
    ],
    revisions: [],
  });
  assert.deepEqual(reader.reads, [`codehash ${hex('1', 40)}`, `codehash ${hex('5', 40)}`, `codehash ${hex('2', 40)}`]);
});

// The command against a fake S3 and a fake \`cast\`.
test('the backfill command mirrors the app files into the bridges files, and writes only with --write', t => {
  const fake = mkdtempSync(path.join(os.tmpdir(), 'oxide-bridges-backfill-test-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const catalog = fakeAws(fake);
  const chain = environmentChain('dev');
  writeFileSync(
    path.join(fake, 'bin', 'cast'),
    [
      '#!/bin/sh',
      'case "$1" in',
      `  chain-id) echo "\${FAKE_CHAIN_ID:-${chain.chainId}}" ;;`,
      `  block) echo ${chain.genesisHash} ;;`,
      `  codehash) echo ${hex('c', 64)} ;;`,
      `  call) echo ${hex('4', 40)} ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const put = (key: string, value: unknown) => catalog.overwrite(key, Buffer.from(JSON.stringify(value)));
  const releases = [legacyRelease, appRelease('dep-v9', 'v1.0.0')];
  put('manifest/v1/dev/apps/releases.json', { schemaVersion: '5', deployments: releases });
  put('manifest/v1/dev/apps/current.json', releases[1]);
  const backfill = (extra: string[] = [], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [cli, 'backfill_bridges_file', '1', bucket, 'dev', ...extra], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...catalog.env,
        TARGET_ENVIRONMENT: 'dev',
        AWS_REGION: 'eu-west-2',
        ETH_RPC_URL: 'http://rpc',
        ...env,
      },
    });
  const bridgeKeys = () =>
    catalog
      .keys()
      .filter(key => key.startsWith('manifest/v1/dev/bridges/'))
      .sort();

  // An RPC of another chain is refused before the command reads a value from it.
  let result = backfill(['--write'], { FAKE_CHAIN_ID: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /L1 network differs from the environment chain/);
  assert.deepEqual(bridgeKeys(), []);

  result = backfill();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would publish https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/releases\.json/);
  assert.deepEqual(bridgeKeys(), []);

  result = backfill(['--write']);
  assert.equal(result.status, 0, result.stderr);
  const written = catalog.read('manifest/v1/dev/bridges/releases.json') as { deployments: Json[] };
  assert.deepEqual(
    written.deployments.map(item => [item.deploymentId, item.label, item.portalOwner, item.revisions]),
    [
      ['dep-legacy', 'dep-legacy', undefined, []],
      ['dep-v9', 'v1.0.0', hex('4', 40), []],
    ],
  );
  assert.deepEqual(catalog.read('manifest/v1/dev/bridges/current.json'), written.deployments[1]);

  // A second run finds the bridges files in step and changes nothing.
  result = backfill(['--write']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Unchanged: https:\/\/oxide\.dev\.zk\.money\/v1\/dev\/bridges\/releases\.json/);
  assert.doesNotMatch(result.stdout, /Published/);
});
