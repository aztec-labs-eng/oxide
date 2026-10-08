import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { relayerUnit } from '../relayer/relayer_record.js';
import { fleetUnit } from '../tee/fleet_record.js';
import { addBridge, addChannel, bridgeCandidate, dependsOn, fakeAws, hex, hostRelease, portal, seed } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('relayer_prepare derives its config from linked bridge, channel, and fleet receipts', t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-prepare-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const catalog = fakeAws(work);
  const { ref: bridgeRef, seedRef, candidate } = addBridge(catalog, 'brg-v6');
  const hostRef = catalog.add('deployments/host/enc-006-abc', hostRelease(catalog, 'enc-006-abc', bridgeRef));
  const image = (name: string) => catalog.add(`deployments/service/${name}`, { service: name });
  const services = { registrar: image('registrar'), router: image('router') };
  const fleetCandidate = (bridge: typeof bridgeRef) => ({
    stage: 'ready',
    requires: { bridge: dependsOn(catalog, 'identity', bridge) },
    host: hostRef,
    services,
    amiId: 'ami-1234abcd',
    outputs: { platform: {}, services: { router_url: 'https://router.dev.example' }, releases: {} },
    readiness: { ready: true },
  });
  const fleetRef = catalog.addRecord(fleetUnit, 'flt-v6', fleetCandidate(bridgeRef));
  const channelRef = addChannel(catalog, 'chn-v1');

  const prepare = (refs: { bridge: unknown; channel: unknown; fleet: unknown }, extra: Record<string, string> = {}) => {
    for (const [name, ref] of Object.entries(refs))
      writeFileSync(path.join(work, `${name}-ref.json`), JSON.stringify(ref));
    return spawnSync(
      process.execPath,
      [
        cli,
        'relayer_prepare',
        path.join(work, 'relayer-config.json'),
        path.join(work, 'out'),
        path.join(work, 'bridge-ref.json'),
        path.join(work, 'channel-ref.json'),
        path.join(work, 'fleet-ref.json'),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ...catalog.env,
          TARGET_ENVIRONMENT: 'dev',
          RELAYER_ID: 'rly-v6',
          RELEASE_BUCKET: 'oxidepoc-releases-dev-test',
          AWS_REGION: 'eu-west-2',
          RELAYER_STATE_BUCKET: 'oxidepoc-relayer-tfstate-dev-test',
          RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test',
          RELAYER_DEPLOYMENT_ENV_MANIFEST_URL: '',
          ...extra,
        },
      },
    );
  };
  const prepared = prepare({ bridge: bridgeRef, channel: channelRef, fleet: fleetRef });
  assert.equal(prepared.status, 0, prepared.stderr);
  const config = JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8'));
  assert.equal(config.portal_address, portal.toLowerCase());
  assert.equal(config.catalog_bucket, 'oxidepoc-releases-dev-test');
  assert.equal(config.catalog_prefix, 'oxide-poc/dev/');
  assert.equal(config.aztec_node_url_parameter, '/oxide/dev/deploy/AZTEC_NODE_URL');
  assert.deepEqual(config.receipts, { bridge: bridgeRef, channel: channelRef, fleet: fleetRef });
  assert.equal('ami_id' in config, false);
  assert.equal('vpc_cidr' in config, false);
  assert.equal('aztec_api_key_enabled' in config, false);
  assert.equal(config.allow_unprofitable, false);
  // A plain bridge pays the relayer in its Portal's underlying.
  assert.equal(config.payout_token, seed.underlyingAddress.toLowerCase());
  assert.equal('alarm_topic_arn' in config, false);
  assert.equal('deployment_env_manifest_url' in config, false);

  const watching = prepare(
    { bridge: bridgeRef, channel: channelRef, fleet: fleetRef },
    { RELAYER_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.dev.example/dev.v4.json' },
  );
  assert.equal(watching.status, 0, watching.stderr);
  assert.equal(
    JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).deployment_env_manifest_url,
    'https://manifest.dev.example/dev.v4.json',
  );

  const belowCost = prepare(
    { bridge: bridgeRef, channel: channelRef, fleet: fleetRef },
    { RELAYER_ALLOW_UNPROFITABLE: 'true' },
  );
  assert.equal(belowCost.status, 0, belowCost.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).allow_unprofitable, true);

  // A Sky bridge holds sUSDS but pays tips in the pinned DAI, so that is the relayer's payout token.
  const pin = (digit: string) => ({ address: hex(digit, 40), codeHash: hex(digit, 64) });
  const skySeed = {
    ...seed,
    fpcFundingCut: '0',
    withdrawalExecutor: {
      kind: 'sky',
      dai: pin('D'),
      usds: pin('E'),
      sUsds: { address: seed.underlyingAddress, codeHash: seed.underlyingCodeHash },
      daiUsds: pin('F'),
      daiPortal: pin('A'),
      fpcFunder: pin('B'),
    },
  };
  const { ref: skyBridgeRef } = addBridge(catalog, 'brg-sky', {}, true, skySeed);
  const skyHostRef = catalog.add('deployments/host/enc-sky-abc', hostRelease(catalog, 'enc-sky-abc', skyBridgeRef));
  const skyFleetRef = catalog.addRecord(fleetUnit, 'flt-sky', { ...fleetCandidate(skyBridgeRef), host: skyHostRef });
  const sky = prepare({ bridge: skyBridgeRef, channel: channelRef, fleet: skyFleetRef }, { RELAYER_ID: 'rly-sky' });
  assert.equal(sky.status, 0, sky.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).payout_token, hex('d', 40));
  // The channel belongs to an L2, not to a bridge; a pair on another rollup does not serve.
  const otherRollup = addChannel(catalog, 'chn-v3', { rollupVersion: '7', rollup: hex('5', 40) });
  const otherChain = prepare({ bridge: bridgeRef, channel: otherRollup, fleet: fleetRef });
  assert.notEqual(otherChain.status, 0);
  assert.match(otherChain.stderr, /relayer channel is on another L2 than its bridge/);
  const offChainBridge = catalog.add('deployments/bridge/brg-v6', {
    ...catalog.read(bridgeRef.path),
    l1ChainId: 1,
  });
  const offChain = prepare({ bridge: offChainBridge, channel: channelRef, fleet: fleetRef });
  assert.notEqual(offChain.status, 0);
  assert.match(offChain.stderr, /bridge receipt was deployed on another chain/);

  // A fleet keeps the bridge revision its host was built with: another revision of the bridge serves, another bridge not.
  const earlier = catalog.addRecord(
    bridgeUnit,
    'brg-v6',
    { ...candidate, proverSubsidy: hex('1', 40) },
    { current: false },
  );
  const earlierFleet = catalog.addRecord(fleetUnit, 'flt-v6', fleetCandidate(earlier), { current: false });
  const revised = prepare({ bridge: bridgeRef, channel: channelRef, fleet: earlierFleet });
  assert.equal(revised.status, 0, revised.stderr);
  const otherBridge = catalog.addRecord(
    bridgeUnit,
    'brg-v6',
    bridgeCandidate('brg-v6', seedRef, { certManager: hex('1', 40) }),
    { current: false },
  );
  const staleFleet = catalog.addRecord(fleetUnit, 'flt-v6', fleetCandidate(otherBridge), { current: false });
  const wrongFleet = prepare({ bridge: bridgeRef, channel: channelRef, fleet: staleFleet });
  assert.notEqual(wrongFleet.status, 0);
  assert.match(wrongFleet.stderr, /relayer fleet serves another bridge/);

  // A relayer ID stays on its channel: its L2 cursor follows one Broadcaster.
  catalog.addRecord(relayerUnit, 'rly-v6', {
    stage: 'deployed',
    requires: {
      bridge: dependsOn(catalog, 'exact', bridgeRef),
      fleet: dependsOn(catalog, 'identity', fleetRef),
      channel: dependsOn(catalog, 'identity', channelRef),
    },
    image: {},
    foundation: {},
    runtime: {},
  });
  assert.equal(prepare({ bridge: bridgeRef, channel: channelRef, fleet: fleetRef }).status, 0);
  // A new bridge on the same channel is a new revision of the same relayer, served by that bridge's own fleet.
  const { ref: nextBridge } = addBridge(catalog, 'brg-v7');
  const nextHost = catalog.add('deployments/host/enc-007-abc', hostRelease(catalog, 'enc-007-abc', nextBridge));
  const nextFleet = catalog.addRecord(fleetUnit, 'flt-v7', { ...fleetCandidate(nextBridge), host: nextHost });
  const moved = prepare({ bridge: nextBridge, channel: channelRef, fleet: nextFleet });
  assert.equal(moved.status, 0, moved.stderr);
  const secondChannel = addChannel(catalog, 'chn-v2', { executor: { address: hex('C', 40), codeHash: hex('b', 64) } });
  const switched = prepare({ bridge: bridgeRef, channel: secondChannel, fleet: fleetRef });
  assert.notEqual(switched.status, 0);
  assert.match(switched.stderr, /channel is fixed for rly-v6; a new value needs a new relayer ID/);
});
