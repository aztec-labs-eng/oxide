import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const prefix = 'oxide-poc/dev/';
const id = 'flt-dev-test';
const hostId = 'enc-dev-test-001';
const dev = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../infra/root/env.json', import.meta.url)),
  'utf8')).environments.dev;
const devAccount = dev.accountId;
const chain = dev.chain;

const fakeAws = `#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const mapFile = process.env.FAKE_S3_MAP;
const objects = JSON.parse(readFileSync(mapFile, 'utf8'));
const key = flag('--key');
const bytes = objects[key] && Buffer.from(objects[key], 'base64');
if (args[0] !== 's3api') process.exit(2);
if (args[1] === 'get-object') {
  if (!bytes) { console.error('NoSuchKey'); process.exit(1); }
  const afterKey = args[args.indexOf('--key') + 2];
  writeFileSync(afterKey.startsWith('--') ? args.at(-1) : afterKey, bytes);
  console.log(JSON.stringify({ ETag: '"' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '"' }));
} else if (args[1] === 'head-object') {
  if (!bytes) process.exit(1);
  console.log(JSON.stringify({ ChecksumSHA256: createHash('sha256').update(bytes).digest('base64') }));
} else if (args[1] === 'put-object') {
  if (args.includes('--if-none-match') && bytes) { console.error('PreconditionFailed'); process.exit(1); }
  if (args.includes('--if-match') && (!bytes || flag('--if-match') !==
      '"' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '"')) {
    console.error('PreconditionFailed'); process.exit(1);
  }
  const next = readFileSync(flag('--body'));
  objects[key] = next.toString('base64');
  writeFileSync(mapFile, JSON.stringify(objects));
  console.log('{}');
} else process.exit(2);
`;

test('first fleet uses exact records and only advances current after readiness', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-fleet-catalog-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'aws'), fakeAws, { mode: 0o755 });
  const mapFile = path.join(directory, 'objects.json');
  const objects: Record<string, string> = {};
  const add = (suffix: string, value: unknown) => {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    const digest = hash(bytes);
    const ref = { path: `${prefix}${suffix.replace('$sha', digest)}`, sha256: digest };
    objects[ref.path] = bytes.toString('base64');
    return ref;
  };
  const artifactBytes = Buffer.from('token artifact');
  const artifactSha = hash(artifactBytes);
  const artifact = { path: `${prefix}artifacts/contracts/l2-token/${artifactSha}/OxideToken.json`, sha256: artifactSha };
  objects[artifact.path] = artifactBytes.toString('base64');
  const coreFields = { stage: 'core', environment: 'dev', bridgeId: 'brg-dev-test',
    l1ChainId: chain.chainId, l1GenesisHash: chain.genesisHash, rollupVersion: chain.rollupVersion,
    rollup: chain.rollup, token: `0x${'2'.repeat(64)}`, l2Artifact: artifact };
  const core = add('deployments/bridge/brg-dev-test/$sha.json', { ...coreFields, portal: `0x${'1'.repeat(40)}` });
  const host = add(`deployments/host/${hostId}/$sha.json`, {
    environment: 'dev', hostReleaseId: hostId, core,
    sourceCommit: 'a'.repeat(40), builder: {}, dockerImageId: `sha256:${'b'.repeat(64)}`,
    eif: { path: `${prefix}artifacts/host/eif/${'c'.repeat(64)}/oxide.eif`, sha256: 'c'.repeat(64) },
    hostRuntimeBundle: { path: `${prefix}artifacts/host/runtime/${'d'.repeat(64)}/host-runtime.tar.gz`, sha256: 'd'.repeat(64) },
    proxyBundle: { path: `${prefix}artifacts/host/proxy/${'e'.repeat(64)}/proxy.bundle`, sha256: 'e'.repeat(64) },
    measurements: { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) },
    bridgeContext: { PORTAL_ADDRESS: `0x${'1'.repeat(40)}`, L1_CHAIN_ID: String(chain.chainId),
      L2_TOKEN_ADDRESS: `0x${'2'.repeat(64)}`, ROLLUP_VERSION: chain.rollupVersion },
  });
  const image = (name: 'registrar' | 'router', digest: string) => add(`deployments/service/${name}/$sha.json`, {
    environment: 'dev', service: name, sourceCommit: 'f'.repeat(40),
    image: `123456789012.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${digest}`,
  });
  const registrar = image('registrar', '1'.repeat(64));
  const router = image('router', '2'.repeat(64));
  writeFileSync(mapFile, JSON.stringify(objects));
  const output = path.join(directory, 'output');
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    FAKE_S3_MAP: mapFile, TEE_CORE_REFERENCE: JSON.stringify(core), TEE_HOST_REFERENCE: JSON.stringify(host),
    TEE_REGISTRAR_REFERENCE: JSON.stringify(registrar), TEE_ROUTER_REFERENCE: JSON.stringify(router),
    TEE_STATE_BUCKET: 'test-state-bucket', ALERTS_TOPIC_ARN: 'arn:aws:sns:eu-west-2:000000000000:alerts',
    RELEASES_KMS_KEY_ARN: 'arn:aws:kms:eu-west-2:000000000000:key/test' };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const prepared = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(prepared.status, 0, prepared.stderr);
  const vars = JSON.parse(readFileSync(path.join(output, 'services-1.tfvars.json'), 'utf8'));
  assert.equal(vars.releases[0].host_release.path, host.path);
  assert.equal(vars.registrar_image.endsWith(`@sha256:${'1'.repeat(64)}`), true);
  assert.equal(vars.expected_account_id, devAccount);

  env.TEE_ROUTER_REFERENCE = JSON.stringify(registrar);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /wrong component/);
  env.TEE_ROUTER_REFERENCE = JSON.stringify(router);
  env.TEE_HOST_REFERENCE = JSON.stringify({ ...host, sha256: '0'.repeat(64) });
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /content addressed/);
  env.TEE_HOST_REFERENCE = JSON.stringify(host);
  const changedCore = add('deployments/bridge/brg-dev-test/$sha.json', { ...coreFields, portal: `0x${'9'.repeat(40)}` });
  writeFileSync(mapFile, JSON.stringify(objects));
  env.TEE_CORE_REFERENCE = JSON.stringify(changedCore);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /different core receipt/);
  const otherChain = add('deployments/bridge/brg-dev-test/$sha.json', { ...coreFields, portal: `0x${'1'.repeat(40)}`,
    rollup: `0x${'4'.repeat(40)}` });
  writeFileSync(mapFile, JSON.stringify(objects));
  env.TEE_CORE_REFERENCE = JSON.stringify(otherChain);
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr,
    /fleet core receipt was deployed on another chain/);
  env.TEE_CORE_REFERENCE = JSON.stringify(core);
  const tampered = { ...objects, [host.path]: Buffer.from('{}').toString('base64') };
  writeFileSync(mapFile, JSON.stringify(tampered));
  assert.match(invoke('prepare_fleet', 'services', id, output, 'test-bucket').stderr, /SHA256 mismatch/);
  writeFileSync(mapFile, JSON.stringify(objects));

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
  const pointer = `${prefix}deployments/fleet/${id}/current.json`;
  assert.equal(JSON.parse(readFileSync(mapFile, 'utf8'))[pointer], undefined);

  const readiness = { ready: true, hostReleaseId: hostId,
    runningTaskDefinitions: { registrar: registrarTask, router: routerTask } };
  writeFileSync(path.join(output, 'readiness.json'), JSON.stringify(readiness));
  const published = invoke('publish_fleet', id, output, 'test-bucket');
  assert.equal(published.status, 0, published.stderr);
  assert.ok(JSON.parse(readFileSync(mapFile, 'utf8'))[pointer]);

  const nextRouter = image('router', '3'.repeat(64));
  const updated = JSON.parse(readFileSync(mapFile, 'utf8'));
  updated[nextRouter.path] = objects[nextRouter.path];
  writeFileSync(mapFile, JSON.stringify(updated));
  env.TEE_ROUTER_REFERENCE = JSON.stringify(nextRouter);
  const next = invoke('prepare_fleet', 'services', id, output, 'test-bucket', '1');
  assert.equal(next.status, 0, next.stderr);
  const selection = JSON.parse(readFileSync(path.join(output, 'selection.json'), 'utf8'));
  assert.deepEqual(selection.host, host);
  assert.equal(selection.amiId, 'ami-1234abcd');
  assert.deepEqual(selection.changes, { first: false, core: false, host: false, services: true });
  const hostPlan = invoke('prepare_fleet', 'releases', id, output, 'test-bucket');
  assert.equal(hostPlan.status, 0, hostPlan.stderr);
  const releaseVars = JSON.parse(readFileSync(path.join(output, 'releases.tfvars.json'), 'utf8'));
  assert.equal(releaseVars.host_id, hostId);
  assert.equal(releaseVars.expected_account_id, devAccount);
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

  const newHostId = 'enc-dev-test-002';
  const hostValue = JSON.parse(Buffer.from(objects[host.path]!, 'base64').toString('utf8'));
  const newHost = add(`deployments/host/${newHostId}/$sha.json`, { ...hostValue, hostReleaseId: newHostId });
  const withHost = JSON.parse(readFileSync(mapFile, 'utf8'));
  withHost[newHost.path] = objects[newHost.path];
  writeFileSync(mapFile, JSON.stringify(withHost));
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
  const raced = JSON.parse(readFileSync(mapFile, 'utf8'));
  const pointerBytes = Buffer.from(raced[pointer], 'base64');
  raced[pointer] = Buffer.from(`  ${pointerBytes.toString('utf8')}`).toString('base64');
  writeFileSync(mapFile, JSON.stringify(raced));
  assert.match(invoke('publish_fleet', id, output, 'test-bucket').stderr, /pointer changed/);
});
