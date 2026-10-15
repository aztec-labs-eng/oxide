import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/tee/verify_tee_fleet.sh', import.meta.url));
const address = `0x${'a'.repeat(40)}`;
const fleet = 'flt-v1';
const host = 'enc-001-001';
const image = (name: string) => `123456789012.dkr.ecr.eu-west-2.amazonaws.com/${name}@sha256:${'a'.repeat(64)}`;

const fakeAws = `#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'ecs describe-services') file=services.json ;;
  'ecs describe-task-definition'|'ecs list-tasks'|'ecs describe-tasks')
    if [[ " $* " == *router* ]]; then service=router; else service=registrar; fi
    case "$2" in
      describe-task-definition) file="$service-definition.json" ;;
      list-tasks) file="$service-list.json" ;;
      describe-tasks) file="$service-tasks.json" ;;
    esac ;;
  'autoscaling describe-auto-scaling-groups') file=pool.json ;;
  'dynamodb scan') file=leases.json ;;
  *) exit 2 ;;
esac
cat "$FAKE_AWS_DIR/$file"
`;

test('fleet readiness requires completed deployments and running selected task revisions', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-verify-fleet-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  mkdirSync(bin);
  const executable = (name: string, contents: string) => writeFileSync(path.join(bin, name), contents, { mode: 0o755 });
  executable('aws', fakeAws);
  executable('curl', '#!/usr/bin/env bash\nexit 0\n');
  // `node -p 'Date.now()'` is the script's clock; any other call is the public probe.
  executable(
    'node',
    `#!/usr/bin/env bash\nif [[ $1 == -p ]]; then echo 1000; exit 0; fi\necho '{"teeAddress":"${address}","sealedResponse":true}'\n`,
  );
  const write = (name: string, value: unknown) =>
    writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(value));
  const output = (value: unknown) => ({ value });
  // Every resource name the script touches comes from these outputs, never from the fleet ID.
  write('services-outputs', {
    fleet_id: output(fleet),
    cluster_name: output('cluster-x'),
    registrar_service_name: output('svc-registrar'),
    router_service_name: output('svc-router'),
    identity_registry_table: output('table-x'),
    registrar_task_definition_arn: output('td-registrar-new'),
    router_task_definition_arn: output('td-router-new'),
    registrar_image: output(image('registrar')),
    router_image: output(image('router')),
    router_url: output('https://fleet.example'),
  });
  write('releases-outputs', { host_id: output(host), autoscaling_group_names: output({ [host]: 'pool-x' }) });
  const service = (name: string) => ({
    serviceName: `svc-${name}`,
    status: 'ACTIVE',
    desiredCount: 1,
    runningCount: 1,
    pendingCount: 0,
    taskDefinition: `td-${name}-new`,
    deployments: [{ status: 'PRIMARY', rolloutState: 'COMPLETED', taskDefinition: `td-${name}-new` }],
  });
  const services = { failures: [], services: [service('registrar'), service('router')] };
  write('services', services);
  for (const name of ['registrar', 'router']) {
    write(`${name}-definition`, { taskDefinition: { containerDefinitions: [{ image: image(name) }] } });
    write(`${name}-list`, { taskArns: [`task-${name}`] });
    write(`${name}-tasks`, {
      failures: [],
      tasks: [{ taskDefinitionArn: `td-${name}-new`, lastStatus: 'RUNNING', desiredStatus: 'RUNNING' }],
    });
  }
  write('pool', {
    AutoScalingGroups: [{ DesiredCapacity: 1, Instances: [{ LifecycleState: 'InService', HealthStatus: 'Healthy' }] }],
  });
  write('leases', {
    Items: [
      {
        Status: { S: 'READY' },
        ReleaseId: { S: host },
        TeeAddress: { S: address },
        LeaseExpiresAt: { N: '9999999999999' },
      },
    ],
  });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, FAKE_AWS_DIR: directory };
  const verify = () => spawnSync('bash', [script, fleet, directory], { env, encoding: 'utf8' });
  const readiness = path.join(directory, 'readiness.json');

  services.services[1]!.deployments[0]!.rolloutState = 'IN_PROGRESS';
  write('services', services);
  const incomplete = verify();
  assert.match(incomplete.stderr, /has not completed/, JSON.stringify(incomplete));
  assert.equal(existsSync(readiness), false);

  services.services[1]!.deployments[0]!.rolloutState = 'COMPLETED';
  write('services', services);
  write('router-tasks', {
    failures: [],
    tasks: [{ taskDefinitionArn: 'td-router-old', lastStatus: 'RUNNING', desiredStatus: 'RUNNING' }],
  });
  assert.match(verify().stderr, /different revision/);
  assert.equal(existsSync(readiness), false);

  write('router-tasks', {
    failures: [],
    tasks: [{ taskDefinitionArn: 'td-router-new', lastStatus: 'RUNNING', desiredStatus: 'RUNNING' }],
  });
  const passed = verify();
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(JSON.parse(readFileSync(readiness, 'utf8')).runningTaskDefinitions, {
    registrar: 'td-registrar-new',
    router: 'td-router-new',
  });

  write('leases', {
    Items: [
      { Status: { S: 'READY' }, ReleaseId: { S: host }, TeeAddress: { S: address }, LeaseExpiresAt: { N: '999' } },
    ],
  });
  assert.match(verify().stderr, /0 of 1 hosts hold a live READY lease/);
  assert.equal(existsSync(readiness), false);

  // A larger pool is ready only when every desired host is in service and holds a READY lease.
  const inService = { LifecycleState: 'InService', HealthStatus: 'Healthy' };
  const lease = (tee: string) => ({
    Status: { S: 'READY' },
    ReleaseId: { S: host },
    TeeAddress: { S: tee },
    LeaseExpiresAt: { N: '9999999999999' },
  });
  write('pool', { AutoScalingGroups: [{ DesiredCapacity: 3, Instances: [inService, inService] }] });
  write('leases', { Items: [lease(address)] });
  assert.match(verify().stderr, /fewer than 3 healthy InService hosts/);
  write('pool', { AutoScalingGroups: [{ DesiredCapacity: 3, Instances: [inService, inService, inService] }] });
  assert.match(verify().stderr, /1 of 3 hosts hold a live READY lease/);
  assert.equal(existsSync(readiness), false);
  write('leases', { Items: [lease(address), lease(`0x${'b'.repeat(40)}`), lease(`0x${'c'.repeat(40)}`)] });
  const pool = verify();
  assert.equal(pool.status, 0, pool.stderr);
  assert.equal(JSON.parse(readFileSync(readiness, 'utf8')).readyLeases, 3);
});
