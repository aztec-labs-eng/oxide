import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bridgeUnit } from '../core_receipt.js';
import { fleetUnit } from '../fleet_catalog.js';
import { relayerUnit } from '../relayer.js';
import { addChannel, addCore, coreCandidate, dependsOn, fakeAws, hex, hostRelease,
  portal } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

test('relayer_prepare derives its config from linked core, channel, and fleet receipts', t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-prepare-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const catalog = fakeAws(work);
  const { ref: coreRef, seedRef, candidate } = addCore(catalog, 'brg-006');
  const hostRef = catalog.add('deployments/host/enc-006-abc', hostRelease(catalog, 'enc-006-abc', coreRef));
  const image = (name: string) => catalog.add(`deployments/service/${name}`, { service: name });
  const services = { registrar: image('registrar'), router: image('router') };
  const fleetCandidate = (core: typeof coreRef) => ({ stage: 'ready',
    requires: { core: dependsOn(catalog, 'identity', core) }, host: hostRef, services, amiId: 'ami-1234abcd',
    outputs: { platform: {}, services: { router_url: 'https://router.dev.example' }, releases: {} },
    readiness: { ready: true } });
  const fleetRef = catalog.addRecord(fleetUnit, 'flt-006', fleetCandidate(coreRef));
  const channelRef = addChannel(catalog, 'chn-001');

  const prepare = (refs: { core: unknown; channel: unknown; fleet: unknown }, extra: Record<string, string> = {}) => {
    for (const [name, ref] of Object.entries(refs)) writeFileSync(path.join(work, `${name}-ref.json`), JSON.stringify(ref));
    return spawnSync(process.execPath, [cli, 'relayer_prepare', path.join(work, 'relayer-config.json'),
      path.join(work, 'out'), path.join(work, 'core-ref.json'), path.join(work, 'channel-ref.json'),
      path.join(work, 'fleet-ref.json')], {
      encoding: 'utf8',
      env: { ...process.env, ...catalog.env,
        TARGET_ENVIRONMENT: 'dev', RELAYER_ID: 'rly-006', RELEASE_BUCKET: 'oxidepoc-releases-dev-test',
        AWS_REGION: 'eu-west-2', RELAYER_STATE_BUCKET: 'oxidepoc-relayer-tfstate-dev-test',
        RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test',
        RELAYER_VPC_CIDR: '10.42.0.0/16', RELAYER_AVAILABILITY_ZONES: '["eu-west-2a","eu-west-2b"]',
        RELAYER_AMI_ID: 'ami-0abc123', RELAYER_AZTEC_API_KEY_ENABLED: 'true',
        RELAYER_DEPLOYMENT_ENV_MANIFEST_URL: '', ...extra },
    });
  };
  const prepared = prepare({ core: coreRef, channel: channelRef, fleet: fleetRef });
  assert.equal(prepared.status, 0, prepared.stderr);
  const config = JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8'));
  assert.equal(config.portal_address, portal.toLowerCase());
  assert.equal(config.catalog_bucket, 'oxidepoc-releases-dev-test');
  assert.deepEqual(config.receipts, { core: coreRef, channel: channelRef, fleet: fleetRef });
  assert.deepEqual(config.availability_zones, ['eu-west-2a', 'eu-west-2b']);
  assert.equal(config.aztec_api_key_enabled, true);
  assert.equal(config.allow_unprofitable, false);
  assert.equal('alarm_topic_arn' in config, false);
  assert.equal('deployment_env_manifest_url' in config, false);

  const watching = prepare({ core: coreRef, channel: channelRef, fleet: fleetRef },
    { RELAYER_DEPLOYMENT_ENV_MANIFEST_URL: 'https://manifest.dev.example/dev.v4.json' });
  assert.equal(watching.status, 0, watching.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).deployment_env_manifest_url,
    'https://manifest.dev.example/dev.v4.json');

  const belowCost = prepare({ core: coreRef, channel: channelRef, fleet: fleetRef },
    { RELAYER_ALLOW_UNPROFITABLE: 'true' });
  assert.equal(belowCost.status, 0, belowCost.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(work, 'relayer-config.json'), 'utf8')).allow_unprofitable, true);

  // The channel belongs to the chain, not to a bridge; a pair on another rollup does not serve.
  const otherRollup = catalog.add('deployments/channel/chn-002', { ...catalog.read(channelRef.path), id: 'chn-002',
    rollup: hex('5', 40) });
  const otherChain = prepare({ core: coreRef, channel: otherRollup, fleet: fleetRef });
  assert.notEqual(otherChain.status, 0);
  assert.match(otherChain.stderr, /channel is on another chain/);
  const offChainCore = catalog.add('deployments/bridge/brg-006', { ...catalog.read(coreRef.path), rollup: hex('5', 40) });
  const offChain = prepare({ core: offChainCore, channel: channelRef, fleet: fleetRef });
  assert.notEqual(offChain.status, 0);
  assert.match(offChain.stderr, /core receipt was deployed on another chain/);

  // A fleet keeps the core revision its host was built with: another revision of the bridge serves, another bridge not.
  const earlier = catalog.addRecord(bridgeUnit, 'brg-006', { ...candidate, proverSubsidy: hex('1', 40) },
    { current: false });
  const earlierFleet = catalog.addRecord(fleetUnit, 'flt-006', fleetCandidate(earlier), { current: false });
  const revised = prepare({ core: coreRef, channel: channelRef, fleet: earlierFleet });
  assert.equal(revised.status, 0, revised.stderr);
  const otherCore = catalog.addRecord(bridgeUnit, 'brg-006', coreCandidate('brg-006', seedRef,
    { certManager: hex('1', 40) }), { current: false });
  const staleFleet = catalog.addRecord(fleetUnit, 'flt-006', fleetCandidate(otherCore), { current: false });
  const wrongFleet = prepare({ core: coreRef, channel: channelRef, fleet: staleFleet });
  assert.notEqual(wrongFleet.status, 0);
  assert.match(wrongFleet.stderr, /relayer fleet serves another bridge/);

  // A relayer ID stays on its bridge and its channel: its L2 cursor follows one Broadcaster.
  catalog.addRecord(relayerUnit, 'rly-006', { stage: 'deployed', requires: {
    core: dependsOn(catalog, 'exact', coreRef), fleet: dependsOn(catalog, 'identity', fleetRef),
    channel: dependsOn(catalog, 'identity', channelRef) }, image: {}, foundation: {}, runtime: {} });
  assert.equal(prepare({ core: coreRef, channel: channelRef, fleet: fleetRef }).status, 0);
  const secondChannel = addChannel(catalog, 'chn-002', { executor: { address: hex('C', 40), codeHash: hex('b', 64) } });
  const switched = prepare({ core: coreRef, channel: secondChannel, fleet: fleetRef });
  assert.notEqual(switched.status, 0);
  assert.match(switched.stderr, /channel is fixed for rly-006; a new value needs a new relayer ID/);
});
