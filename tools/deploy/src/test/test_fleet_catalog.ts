import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bridgeUnit } from '../core_receipt.js';
import { fleetUnit } from '../fleet_catalog.js';
import { addCore, coreCandidate, dev, fakeAws, hex, hostRelease } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const id = 'flt-001';
// A release names a build of a bridge, not a fleet.
const hostId = 'enc-0123456789ab';

test('first fleet uses exact records and only advances current after readiness', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-fleet-catalog-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalog = fakeAws(directory);
  const artifact = catalog.addBytes('artifacts/contracts/l2-token', Buffer.from('token artifact'), 'OxideToken.json');
  const l2Artifact = { ...artifact, classId: hex('7', 64) };
  const { ref: core, seedRef } = addCore(catalog, 'brg-001', { l2Artifact });
  const host = catalog.add(`deployments/host/${hostId}`, hostRelease(catalog, hostId, core));
  const image = (name: 'registrar' | 'router', digest: string) => catalog.add(`deployments/service/${name}`, {
    environment: 'dev', service: name, sourceCommit: 'f'.repeat(40),
    image: `123456789012.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${digest}`,
  });
  const registrar = image('registrar', '1'.repeat(64));
  const router = image('router', '2'.repeat(64));
  const output = path.join(directory, 'output');
  const env: NodeJS.ProcessEnv = { ...process.env, ...catalog.env,
    TEE_CORE_REFERENCE: JSON.stringify(core), TEE_HOST_REFERENCE: JSON.stringify(host),
    TEE_REGISTRAR_REFERENCE: JSON.stringify(registrar), TEE_ROUTER_REFERENCE: JSON.stringify(router),
    TEE_STATE_BUCKET: 'test-state-bucket', ALERTS_TOPIC_ARN: 'arn:aws:sns:eu-west-2:000000000000:alerts',
    RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test' };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const prepared = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(prepared.status, 0, prepared.stderr);
  const vars = JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'));
  assert.equal(vars.releases[0].host_release.path, host.path);
  assert.equal(vars.registrar_image.endsWith(`@sha256:${'1'.repeat(64)}`), true);
  assert.equal(vars.expected_account_id, dev.accountId);

  env.TEE_ROUTER_REFERENCE = JSON.stringify(registrar);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /wrong component/);
  env.TEE_ROUTER_REFERENCE = JSON.stringify(router);
  env.TEE_HOST_REFERENCE = JSON.stringify({ ...host, sha256: '0'.repeat(64) });
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /content addressed/);
  env.TEE_HOST_REFERENCE = JSON.stringify(host);
  const changedCore = catalog.addRecord(bridgeUnit, 'brg-001', coreCandidate('brg-001', seedRef, { l2Artifact,
    portal: hex('9', 40), l2Deployment: { address: hex('2', 64), portal: hex('9', 40), verifiedAt: 'checkpointed',
      classId: hex('7', 64) } }), { current: false });
  env.TEE_CORE_REFERENCE = JSON.stringify(changedCore);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr,
    /host release was built for another bridge/);
  // Any revision of the fleet's bridge serves; the services root still gets the core the host was built with.
  const periphery = catalog.addRecord(bridgeUnit, 'brg-001', coreCandidate('brg-001', seedRef, { l2Artifact,
    proverSubsidy: hex('8', 40) }), { current: false });
  env.TEE_CORE_REFERENCE = JSON.stringify(periphery);
  const revised = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(revised.status, 0, revised.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8')).releases[0].core, core);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8')).core, periphery);
  env.TEE_CORE_REFERENCE = JSON.stringify(core);
  assert.equal(invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1').status, 0);
  const otherChain = catalog.add('deployments/bridge/brg-001', { ...catalog.read(core.path),
    rollup: hex('4', 40) });
  env.TEE_CORE_REFERENCE = JSON.stringify(otherChain);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr,
    /core receipt was deployed on another chain/);
  const otherBridge = addCore(catalog, 'brg-002', { l2Artifact }).ref;
  env.TEE_CORE_REFERENCE = JSON.stringify(otherBridge);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr,
    /host release was built for another bridge/);
  env.TEE_CORE_REFERENCE = JSON.stringify(core);
  const hostBytes = Buffer.from(JSON.stringify(catalog.read(host.path)));
  catalog.overwrite(host.path, Buffer.from('{}'));
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /SHA256 mismatch/);
  catalog.overwrite(host.path, Buffer.from(`${JSON.stringify(JSON.parse(hostBytes.toString()), null, 2)}\n`));

  const tfOutput = (value: unknown) => ({ value, type: 'string', sensitive: false });
  const registrarTask = 'registrar-task-1';
  const routerTask = 'router-task-1';
  writeFileSync(path.join(output, 'platform-outputs.json'), JSON.stringify({ fleet_id: tfOutput(id) }));
  writeFileSync(path.join(output, 'services-outputs.json'), JSON.stringify({
    fleet_id: tfOutput(id), core_ref: tfOutput(core), host_ref: tfOutput(host),
    registrar_image: tfOutput(vars.registrar_image), router_image: tfOutput(vars.router_image),
    registrar_task_definition_arn: tfOutput(registrarTask), router_task_definition_arn: tfOutput(routerTask),
  }));
  writeFileSync(path.join(output, 'releases-outputs.json'), JSON.stringify({
    fleet_id: tfOutput(id), host_id: tfOutput(hostId), host_ref: tfOutput(host),
    host_ami_id: tfOutput('ami-1234abcd'),
  }));
  const failed = invoke('publish_fleet', id, output, 'test-bucket');
  assert.notEqual(failed.status, 0);
  const pointer = `oxide-poc/dev/deployments/fleet/${id}/current.json`;
  assert.equal(catalog.keys().includes(pointer), false);

  const readiness = { ready: true, hostReleaseId: hostId,
    runningTaskDefinitions: { registrar: registrarTask, router: routerTask }, verifiedAt: '2026-10-01T00:00:00Z' };
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify(readiness));
  const published = invoke('publish_fleet', id, output, 'test-bucket');
  assert.equal(published.status, 0, published.stderr);
  const first = JSON.parse(published.stdout);
  assert.deepEqual(catalog.read(pointer), first);
  const record = catalog.read(first.path);
  assert.equal(record.kind, 'fleet');
  assert.equal(record.stage, 'ready');
  assert.equal(record.previous, null);
  assert.equal('core' in record, false);
  assert.deepEqual(record.requires, { core: { kind: 'bridge', id: 'brg-001',
    anchorSha256: catalog.read(core.path).anchorSha256, pin: 'identity', ref: core } });

  // Fleet IDs are free names: a second fleet runs the same release of the same bridge.
  const sibling = invoke('prepare_fleet', 'services', 'flt-002', path.join(directory, 'sibling'), 'test-bucket', '1');
  assert.equal(sibling.status, 0, sibling.stderr);
  // The first revision fixed this fleet's bridge; moving it needs a new fleet ID.
  const otherBridgeHost = catalog.add('deployments/host/enc-fedcba987654',
    hostRelease(catalog, 'enc-fedcba987654', otherBridge));
  env.TEE_CORE_REFERENCE = JSON.stringify(otherBridge);
  env.TEE_HOST_REFERENCE = JSON.stringify(otherBridgeHost);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1').stderr,
    /core is fixed for flt-001; a new value needs a new fleet ID/);
  env.TEE_CORE_REFERENCE = JSON.stringify(core);
  env.TEE_HOST_REFERENCE = JSON.stringify(host);

  const nextRouter = image('router', '3'.repeat(64));
  env.TEE_ROUTER_REFERENCE = JSON.stringify(nextRouter);
  const next = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(next.status, 0, next.stderr);
  const selection = JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8'));
  assert.deepEqual(selection.host, host);
  assert.equal(selection.amiId, 'ami-1234abcd');
  assert.deepEqual(selection.previous, first);
  assert.deepEqual(selection.changes, { first: false, core: false, host: false, services: true });
  const hostPlan = invoke('prepare_fleet', 'releases', id, output, 'test-bucket');
  assert.equal(hostPlan.status, 0, hostPlan.stderr);
  const releaseVars = JSON.parse(readFileSync(path.join(output, 'releases.tfvars.json'), 'utf8'));
  assert.equal(releaseVars.host_id, hostId);
  assert.equal(releaseVars.expected_account_id, dev.accountId);
  assert.deepEqual(releaseVars.hosts, { [hostId]: { ref: host, ami_id: 'ami-1234abcd' } });
  const nextServices = JSON.parse(readFileSync(path.join(output, 'services-outputs.json'), 'utf8'));
  nextServices.router_image = tfOutput(`123456789012.dkr.ecr.eu-west-2.amazonaws.com/router@sha256:${'3'.repeat(64)}`);
  nextServices.router_task_definition_arn = tfOutput('router-task-2');
  writeFileSync(path.join(output, 'services-outputs.json'), JSON.stringify(nextServices));
  assert.match(invoke('publish_fleet', id, output, 'test-bucket').stderr, /does not match selected service revisions/);
  readiness.runningTaskDefinitions.router = 'router-task-2';
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify(readiness));
  const serviceUpdate = invoke('publish_fleet', id, output, 'test-bucket');
  assert.equal(serviceUpdate.status, 0, serviceUpdate.stderr);
  const second = JSON.parse(serviceUpdate.stdout);
  assert.deepEqual(catalog.read(second.path).previous, first);

  // A rollout that applies nothing new publishes nothing, whatever its readiness evidence says.
  const again = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(again.status, 0, again.stderr);
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify({ ...readiness, verifiedAt: '2026-10-02T00:00:00Z' }));
  const count = catalog.keys().length;
  const unchanged = invoke('publish_fleet', id, output, 'test-bucket');
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(JSON.parse(unchanged.stdout), second);
  assert.equal(catalog.keys().length, count);

  const newHostId = 'enc-ba9876543210';
  const newHost = catalog.add(`deployments/host/${newHostId}`, { ...catalog.read(host.path), hostReleaseId: newHostId });
  env.TEE_ROUTER_REFERENCE = '';
  env.TEE_HOST_REFERENCE = JSON.stringify(newHost);
  const hostUpdate = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(hostUpdate.status, 0, hostUpdate.stderr);
  const hostSelection = JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8'));
  assert.deepEqual(hostSelection.services, { registrar, router: nextRouter });
  assert.deepEqual(hostSelection.changes, { first: false, core: false, host: true, services: false });
  const overlapServices = JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'));
  assert.deepEqual(overlapServices.releases.map((release: { id: string }) => release.id), [newHostId, hostId]);
  assert.deepEqual(overlapServices.releases[1].host_release, host);
  assert.deepEqual(overlapServices.releases[1].core, core);
  env.TEE_OUTPUTS_ONLY = '1';
  const retained = invoke('prepare_fleet', 'releases', id, output, 'test-bucket');
  assert.equal(retained.status, 0, retained.stderr);
  const retainedVars = JSON.parse(readFileSync(path.join(output, 'releases.tfvars.json'), 'utf8'));
  assert.deepEqual(retainedVars.hosts[hostId], { ref: host, ami_id: 'ami-1234abcd' });
  assert.deepEqual(retainedVars.hosts[newHostId].ref, newHost);
  env.TEE_RETAIN_PREVIOUS_HOST = '0';
  const retiredServices = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(retiredServices.status, 0, retiredServices.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'))
    .releases.map((release: { id: string }) => release.id), [newHostId]);
  const retired = invoke('prepare_fleet', 'releases', id, output, 'test-bucket');
  assert.equal(retired.status, 0, retired.stderr);
  const retiredVars = JSON.parse(readFileSync(path.join(output, 'releases.tfvars.json'), 'utf8'));
  assert.deepEqual(Object.keys(retiredVars.hosts), [newHostId]);
  delete env.TEE_RETAIN_PREVIOUS_HOST;
  delete env.TEE_OUTPUTS_ONLY;

  // Another rollout that moved the fleet after this one was prepared wins; this one publishes nothing.
  const hostServices = JSON.parse(readFileSync(path.join(output, 'services-outputs.json'), 'utf8'));
  hostServices.host_ref = tfOutput(newHost);
  writeFileSync(path.join(output, 'services-outputs.json'), JSON.stringify(hostServices));
  writeFileSync(path.join(output, 'releases-outputs.json'), JSON.stringify({
    fleet_id: tfOutput(id), host_id: tfOutput(newHostId), host_ref: tfOutput(newHost),
    host_ami_id: tfOutput('ami-5678abcd'),
  }));
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify({ ...readiness, hostReleaseId: newHostId }));
  const current = catalog.read(second.path);
  catalog.addRecord(fleetUnit, id, { ...current, stage: 'ready', requires: current.requires as never,
    amiId: 'ami-9999abcd' }, { previous: second });
  assert.match(invoke('publish_fleet', id, output, 'test-bucket').stderr, /flt-001 moved since preparation/);
});
