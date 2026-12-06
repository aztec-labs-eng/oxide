import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { bridgeFactoryUnit } from '../bridge_factory/bridge_factory_receipt.js';
import { fleetUnit } from '../tee/fleet_record.js';
import { addBridgeFactory, bridgeFactoryCandidate, dev, fakeAws, hex, hostRelease } from './fixtures.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const id = 'flt-v1';
// A release names a build of an enclave, not a fleet or a bridge.
const hostId = 'enc-0123456789ab';

test('first fleet uses exact records and only advances current after readiness', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-fleet-catalog-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalog = fakeAws(directory);
  const host = catalog.add(`deployments/host/${hostId}`, hostRelease(hostId));
  const { ref: factory, seedRef, candidate } = addBridgeFactory(catalog, 'bfc-v1', host);
  const image = (name: 'registrar' | 'router', digest: string) =>
    catalog.add(`deployments/service/${name}`, {
      environment: 'dev',
      service: name,
      image: `123456789012.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${digest}`,
    });
  const registrar = image('registrar', '1'.repeat(64));
  const router = image('router', '2'.repeat(64));
  const output = path.join(directory, 'output');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...catalog.env,
    TEE_BRIDGE_FACTORY_REFERENCE: JSON.stringify(factory),
    TEE_HOST_REFERENCE: JSON.stringify(host),
    TEE_REGISTRAR_REFERENCE: JSON.stringify(registrar),
    TEE_ROUTER_REFERENCE: JSON.stringify(router),
    TEE_STATE_BUCKET: 'test-state-bucket',
    ALERTS_TOPIC_ARN: 'arn:aws:sns:eu-west-2:000000000000:alerts',
    RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test',
  };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const prepared = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(prepared.status, 0, prepared.stderr);
  const vars = JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'));
  assert.deepEqual(vars.releases, [{ id: hostId, host_release: host }]);
  // The registrar registers enclaves on the bridge factory's TeeRegistry.
  assert.deepEqual(vars.bridge_factory, factory);
  assert.deepEqual(vars.tee_registry, {
    address: hex('7', 40),
    deployment_block: '17',
    code_hash: hex('7', 64),
    l1_chain_id: dev.chain.chainId,
    rollup_version: candidate.rollupVersion,
  });
  assert.equal(vars.registrar_image.endsWith(`@sha256:${'1'.repeat(64)}`), true);
  assert.equal(vars.registrar_version, `sha256:${'1'.repeat(64)}`);
  assert.equal(vars.router_version, `sha256:${'2'.repeat(64)}`);
  assert.equal(vars.expected_account_id, dev.accountId);

  env.TEE_ROUTER_REFERENCE = JSON.stringify(registrar);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /wrong component/);
  env.TEE_ROUTER_REFERENCE = JSON.stringify(router);
  env.TEE_HOST_REFERENCE = JSON.stringify({ ...host, sha256: '0'.repeat(64) });
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /content addressed/);
  // A host release of another enclave cannot register on the factory's TeeRegistry.
  const otherEnclave = catalog.add(
    'deployments/host/enc-aaaaaaaaaaaa',
    hostRelease('enc-aaaaaaaaaaaa', { pcr0: 'CD'.repeat(48) }),
  );
  env.TEE_HOST_REFERENCE = JSON.stringify(otherEnclave);
  assert.match(
    invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr,
    /PCR0 differs from the PCR0 of bridge factory bfc-v1/,
  );
  // A host release of an enclave built for one bridge is refused.
  const legacy = catalog.add('deployments/host/enc-bbbbbbbbbbbb', {
    ...hostRelease('enc-bbbbbbbbbbbb'),
    bridgeContext: {},
  });
  env.TEE_HOST_REFERENCE = JSON.stringify(legacy);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /built for one bridge/);
  env.TEE_HOST_REFERENCE = JSON.stringify(host);
  // Any revision of the fleet's bridge factory serves.
  const revision = catalog.addRecord(
    bridgeFactoryUnit,
    'bfc-v1',
    bridgeFactoryCandidate('bfc-v1', seedRef, host, { sourceCommit: 'b'.repeat(40) }),
    { current: false, previous: factory },
  );
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(revision);
  const revised = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(revised.status, 0, revised.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8')).bridgeFactory, revision);
  // A rollout may name the factory by ID instead; it runs on the factory's current revision.
  delete env.TEE_BRIDGE_FACTORY_REFERENCE;
  env.TEE_BRIDGE_FACTORY_ID = 'bfc-v1';
  const byId = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(byId.status, 0, byId.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8')).bridgeFactory, factory);
  delete env.TEE_BRIDGE_FACTORY_ID;
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(factory);
  assert.equal(invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1').status, 0);
  const otherChain = catalog.add('deployments/bridge-factory/bfc-v1', { ...catalog.read(factory.path), l1ChainId: 1 });
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(otherChain);
  assert.match(
    invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr,
    /bridge factory receipt was deployed on another chain/,
  );
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(factory);
  const hostBytes = Buffer.from(JSON.stringify(catalog.read(host.path)));
  catalog.overwrite(host.path, Buffer.from('{}'));
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /SHA256 mismatch/);
  catalog.overwrite(host.path, Buffer.from(`${JSON.stringify(JSON.parse(hostBytes.toString()), null, 2)}\n`));

  const tfOutput = (value: unknown) => ({ value, type: 'string', sensitive: false });
  const registrarTask = 'registrar-task-1';
  const routerTask = 'router-task-1';
  writeFileSync(path.join(output, 'platform-outputs.json'), JSON.stringify({ fleet_id: tfOutput(id) }));
  writeFileSync(
    path.join(output, 'services-outputs.json'),
    JSON.stringify({
      fleet_id: tfOutput(id),
      bridge_factory_ref: tfOutput(factory),
      tee_registry: tfOutput(hex('7', 40)),
      host_ref: tfOutput(host),
      registrar_image: tfOutput(vars.registrar_image),
      router_image: tfOutput(vars.router_image),
      registrar_task_definition_arn: tfOutput(registrarTask),
      router_task_definition_arn: tfOutput(routerTask),
    }),
  );
  writeFileSync(
    path.join(output, 'releases-outputs.json'),
    JSON.stringify({
      fleet_id: tfOutput(id),
      host_id: tfOutput(hostId),
      host_ref: tfOutput(host),
      host_ami_id: tfOutput('ami-1234abcd'),
    }),
  );
  const failed = invoke('publish_fleet', id, output, 'test-bucket');
  assert.notEqual(failed.status, 0);
  const pointer = `oxide-poc/dev/deployments/fleet/${id}/current.json`;
  assert.equal(catalog.keys().includes(pointer), false);

  const readiness = {
    ready: true,
    hostReleaseId: hostId,
    runningTaskDefinitions: { registrar: registrarTask, router: routerTask },
    verifiedAt: '2026-10-01T00:00:00Z',
  };
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify(readiness));
  const published = invoke('publish_fleet', id, output, 'test-bucket');
  assert.equal(published.status, 0, published.stderr);
  const first = JSON.parse(published.stdout);
  assert.deepEqual(catalog.read(pointer), first);
  const record = catalog.read(first.path);
  assert.equal(record.kind, 'fleet');
  assert.equal(record.stage, 'ready');
  assert.equal(record.previous, null);
  assert.equal('bridge' in record, false);
  assert.deepEqual(record.requires, {
    bridgeFactory: {
      kind: 'bridgeFactory',
      id: 'bfc-v1',
      anchorSha256: catalog.read(factory.path).anchorSha256,
      pin: 'identity',
      ref: factory,
    },
  });

  // Fleet IDs are free names: a second fleet runs the same release of the same bridge factory.
  const sibling = invoke('prepare_fleet', 'services', 'flt-v2', path.join(directory, 'sibling'), 'test-bucket', '1');
  assert.equal(sibling.status, 0, sibling.stderr);
  // The first revision fixed this fleet's bridge factory; moving it needs a new fleet ID.
  const otherFactory = addBridgeFactory(catalog, 'bfc-v2', host, { teeRegistry: hex('9', 40) }).ref;
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(otherFactory);
  assert.match(
    invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1').stderr,
    /bridgeFactory is fixed for flt-v1; a new value needs a new fleet ID/,
  );
  env.TEE_BRIDGE_FACTORY_REFERENCE = JSON.stringify(factory);

  const nextRouter = image('router', '3'.repeat(64));
  env.TEE_ROUTER_REFERENCE = JSON.stringify(nextRouter);
  const next = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(next.status, 0, next.stderr);
  const selection = JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8'));
  assert.deepEqual(selection.host, host);
  assert.equal(selection.amiId, 'ami-1234abcd');
  assert.deepEqual(selection.previous, first);
  assert.deepEqual(selection.changes, { first: false, bridgeFactory: false, host: false, services: true });
  const hostPlan = invoke('prepare_fleet', 'releases', id, output, 'test-bucket');
  assert.equal(hostPlan.status, 0, hostPlan.stderr);
  const releaseVars = JSON.parse(readFileSync(path.join(output, 'releases.tfvars.json'), 'utf8'));
  assert.equal(releaseVars.host_id, hostId);
  assert.equal(releaseVars.expected_account_id, dev.accountId);
  assert.equal(releaseVars.alarm_topic_arn, env.ALERTS_TOPIC_ARN);
  assert.deepEqual(releaseVars.hosts, { [hostId]: { ref: host, ami_id: 'ami-1234abcd' } });
  // dev has no teeFleet, so the releases root keeps its default host shape.
  for (const name of ['instance_type', 'desired_capacity', 'max_size', 'enclave_cpu_count', 'enclave_memory_mib']) {
    assert.equal(name in releaseVars, false, name);
  }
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
  writeFileSync(
    path.join(output, 'readiness.json'),
    JSON.stringify({ ...readiness, verifiedAt: '2026-10-02T00:00:00Z' }),
  );
  const count = catalog.keys().length;
  const unchanged = invoke('publish_fleet', id, output, 'test-bucket');
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.deepEqual(JSON.parse(unchanged.stdout), second);
  assert.equal(catalog.keys().length, count);

  const newHostId = 'enc-ba9876543210';
  const newHost = catalog.add(`deployments/host/${newHostId}`, {
    ...catalog.read(host.path),
    hostReleaseId: newHostId,
  });
  env.TEE_ROUTER_REFERENCE = '';
  env.TEE_HOST_REFERENCE = JSON.stringify(newHost);
  const hostUpdate = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(hostUpdate.status, 0, hostUpdate.stderr);
  const hostSelection = JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8'));
  assert.deepEqual(hostSelection.services, { registrar, router: nextRouter });
  assert.deepEqual(hostSelection.changes, { first: false, bridgeFactory: false, host: true, services: false });
  const overlapServices = JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'));
  assert.deepEqual(
    overlapServices.releases.map((release: { id: string }) => release.id),
    [newHostId, hostId],
  );
  assert.deepEqual(overlapServices.releases[1], { id: hostId, host_release: host });
  env.TEE_OUTPUTS_ONLY = '1';
  const retained = invoke('prepare_fleet', 'releases', id, output, 'test-bucket');
  assert.equal(retained.status, 0, retained.stderr);
  const retainedVars = JSON.parse(readFileSync(path.join(output, 'releases.tfvars.json'), 'utf8'));
  assert.deepEqual(retainedVars.hosts[hostId], { ref: host, ami_id: 'ami-1234abcd' });
  assert.deepEqual(retainedVars.hosts[newHostId].ref, newHost);
  env.TEE_RETAIN_PREVIOUS_HOST = '0';
  const retiredServices = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(retiredServices.status, 0, retiredServices.stderr);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8')).releases.map(
      (release: { id: string }) => release.id,
    ),
    [newHostId],
  );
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
  writeFileSync(
    path.join(output, 'releases-outputs.json'),
    JSON.stringify({
      fleet_id: tfOutput(id),
      host_id: tfOutput(newHostId),
      host_ref: tfOutput(newHost),
      host_ami_id: tfOutput('ami-5678abcd'),
    }),
  );
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify({ ...readiness, hostReleaseId: newHostId }));
  const current = catalog.read(second.path);
  catalog.addRecord(
    fleetUnit,
    id,
    { ...current, stage: 'ready', requires: current.requires as never, amiId: 'ami-9999abcd' },
    { previous: second },
  );
  assert.match(invoke('publish_fleet', id, output, 'test-bucket').stderr, /flt-v1 moved since preparation/);
});
