import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = path.join(root, 'deployer/bash/resolver/delete_retired_resolver_watcher.sh');
const name = 'oxide-resolver-dev-rop-v1';
// The short name of infra/resolver/foundation/versions.tf for a name longer than 24 characters.
const role = `${name.slice(0, 17)}-${spawnSync('sh', ['-c', `printf '%s' ${name} | sha1sum | cut -c1-6`], { encoding: 'utf8' }).stdout.trim()}-watcher`;

// A fake AWS CLI that answers from FAKE_WORLD and logs every call to FAKE_LOG, one JSON argument list per line.
const fakeAws = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
const world = JSON.parse(fs.readFileSync(process.env.FAKE_WORLD, 'utf8'));
const has = text => args.some(arg => arg.includes(text));
const out = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const op = args[0] + ' ' + args[1];
if (op === 's3 cp') out(world.states[args[2].split('/').slice(3).join('/')] ?? process.exit(1));
if (op === 'ec2 describe-instances') out(has('iam-instance-profile') ? world.profileUsers : world.instances);
if (op === 'ec2 describe-volumes') out(world.volumes);
if (op === 'ec2 describe-security-groups') {
  if (has('${name}-watcher')) out(world.watcherGroups);
  if (has('${name}-proxy')) out('sg-proxy');
  out(['sg-proxy', 'sg-watcher', 'sg-gateway']);
}
if (op === 'ec2 describe-network-interfaces') out(world.interfaces);
if (op === 'ec2 describe-security-group-rules') out(world.rules);
if (op === 'iam get-instance-profile') {
  if (!world.profile) { process.stderr.write('NoSuchEntity'); process.exit(254); }
  out(world.profile);
}
if (op === 'iam get-role') {
  if (!world.role) { process.stderr.write('NoSuchEntity'); process.exit(254); }
  out(world.role);
}
if (op === 'iam list-role-policies') out(world.inline);
if (op === 'iam list-attached-role-policies') out(['arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore']);
if (op === 'iam list-instance-profiles-for-role') out(['${name}-watcher']);
process.exit(0);
`;

const directory = mkdtempSync(path.join(os.tmpdir(), 'retire-watcher-'));
after(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(path.join(directory, 'aws'), fakeAws);
chmodSync(path.join(directory, 'aws'), 0o755);

const emptyState = { resources: [{ mode: 'managed', type: 'aws_security_group', name: 'gateway', instances: [{}] }] };
const retiredWorld = () => ({
  states: {
    'resolver/dev/rop-v1/foundation/terraform.tfstate': emptyState,
    'resolver/dev/rop-v1/runtime/terraform.tfstate': emptyState,
  },
  instances: [],
  profileUsers: [],
  volumes: [{ VolumeId: 'vol-1', State: 'available', Attachments: [] }],
  watcherGroups: [{ GroupId: 'sg-watcher', VpcId: 'vpc-1' }],
  interfaces: [],
  rules: [
    { SecurityGroupRuleId: 'sgr-own', GroupId: 'sg-watcher', IsEgress: true, ReferencedGroupInfo: { GroupId: 'sg-proxy' } },
    {
      SecurityGroupRuleId: 'sgr-proxy',
      GroupId: 'sg-proxy',
      IsEgress: false,
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
      ReferencedGroupInfo: { GroupId: 'sg-watcher' },
    },
  ],
  profile: { InstanceProfile: { Arn: 'arn:profile', Roles: [{ RoleName: role }] } },
  role: { Role: { RoleLastUsed: {} } },
  inline: [],
});

function run(world: unknown, extra: string[] = []) {
  const worldFile = path.join(directory, 'world.json');
  const log = path.join(directory, 'log');
  writeFileSync(worldFile, JSON.stringify(world));
  writeFileSync(log, '');
  const result = spawnSync('bash', [script, 'dev', 'rop-v1', ...extra], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      FAKE_WORLD: worldFile,
      FAKE_LOG: log,
      RESOLVER_STATE_BUCKET: 'state-bucket',
      AWS_REGION: 'eu-west-2',
    },
  });
  const calls = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter(line => line)
    .map(line => JSON.parse(line) as string[]);
  const writes = calls.filter(([, op]) => /^(delete|revoke|remove|detach)-/.test(op!)).map(call => `${call[0]} ${call[1]}`);
  return { ...result, writes };
}

test('the dry run checks everything and deletes nothing', () => {
  const result = run(retiredWorld());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Run again with --delete/);
  assert.deepEqual(result.writes, []);
});

test('--delete revokes the proxy rule before the group and empties the profile and the role before deleting them', () => {
  const result = run(retiredWorld(), ['--delete']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.writes, [
    'ec2 delete-volume',
    'ec2 revoke-security-group-ingress',
    'ec2 delete-security-group',
    'iam remove-role-from-instance-profile',
    'iam delete-instance-profile',
    'iam detach-role-policy',
    'iam delete-role',
  ]);
  assert.doesNotMatch(result.stdout, /Deleted log group/);
});

test('it refuses while a Terraform state still manages the watcher', () => {
  const world = retiredWorld();
  world.states['resolver/dev/rop-v1/runtime/terraform.tfstate'] = {
    resources: [{ mode: 'managed', type: 'aws_instance', name: 'watcher', instances: [{}] }],
  };
  const result = run(world, ['--delete']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /still manages: aws_instance\.watcher/);
  assert.deepEqual(result.writes, []);
});

test('it refuses while a watcher instance exists, the volume is attached, or another rule refers to the group', () => {
  const cases: [string, (world: ReturnType<typeof retiredWorld>) => void, RegExp][] = [
    ['instance', world => void (world.instances = ['i-1'] as never), /watcher instances still exist/],
    [
      'volume',
      world => void (world.volumes = [{ VolumeId: 'vol-1', State: 'in-use', Attachments: [{}] }] as never),
      /attached/,
    ],
    ['interface', world => void (world.interfaces = ['eni-1'] as never), /in use by/],
    [
      'rule',
      world =>
        void world.rules.push({
          SecurityGroupRuleId: 'sgr-other',
          GroupId: 'sg-gateway',
          IsEgress: true,
          ReferencedGroupInfo: { GroupId: 'sg-watcher' },
        } as never),
      /other rules refer.*sgr-other/,
    ],
    ['inline policy', world => void (world.inline = ['runtime'] as never), /inline policies/],
  ];
  for (const [label, change, message] of cases) {
    const world = retiredWorld();
    change(world);
    const result = run(world, ['--delete']);
    assert.equal(result.status, 1, label);
    assert.match(result.stderr, message, label);
    assert.deepEqual(result.writes, [], label);
  }
});

test('it reports nothing to delete once the objects are gone', () => {
  const result = run({ ...retiredWorld(), volumes: [], watcherGroups: [], profile: null, role: null }, ['--delete']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing to delete/);
  assert.deepEqual(result.writes, []);
});
