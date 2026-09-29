import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
/** The enclave input hash accepts only a base image that names its digest. */
const PINNED_BASE = `fixture@sha256:${'0'.repeat(64)}`;
const PCR0 = 'a'.repeat(96);
const DIGEST = `sha256:${'b'.repeat(64)}`;
let work: string;
let repo: string;
let storage: string;
let env: NodeJS.ProcessEnv;

function put(relative: string, content: string) {
  const target = path.join(repo, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function objects() {
  return readdirSync(storage, { recursive: true }).map(String);
}

function stage(overrides: NodeJS.ProcessEnv = {}) {
  return spawnSync('bash', [path.join(repo, 'deploy/fleet-stage.sh')], {
    env: { ...env, ...overrides },
    encoding: 'utf8',
  });
}

function successfulStage(overrides: NodeJS.ProcessEnv = {}) {
  const result = stage(overrides);
  expect({ status: result.status, error: result.status === 0 ? '' : result.stderr }).toEqual({ status: 0, error: '' });
  return JSON.parse(result.stdout.trim()) as Record<string, string>;
}

function snapshot(kind = 'enclave', overrides: NodeJS.ProcessEnv = {}) {
  return execFileSync(
    'node',
    [path.join(repo, 'deploy/artifact-inputs.mjs'), kind, mkdtempSync(path.join(work, 'snapshot-'))],
    {
      env: { ...env, ...overrides },
      encoding: 'utf8',
    },
  ).trim();
}

const FAKE_AWS = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const root = process.env.FAKE_STORAGE;
const key = value('--key');
const file = path.join(root, key || 'unused');
const fail = message => { console.error(message); process.exit(1); };
const write = (target, data) => { fs.mkdirSync(path.dirname(target), {recursive:true}); fs.writeFileSync(target,data); };
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\n');
if (args[0] === 's3api' && args[1] === 'get-object') {
  if (process.env.DENY_CACHE === 'true') fail('(AccessDenied)');
  if (!fs.existsSync(file)) fail('(NoSuchKey)');
  fs.copyFileSync(file, args.at(-1));
} else if (args[0] === 's3api' && args[1] === 'put-object') {
  if (value('--if-none-match') !== '*') fail('conditional write required');
  if (fs.existsSync(file)) fail('(PreconditionFailed)');
  if (process.env.RACE_ARTIFACT) {
    write(file, process.env.RACE_ARTIFACT);
    fail('(PreconditionFailed)');
  }
  write(file, fs.readFileSync(value('--body')));
  if (process.env.LOST_RESPONSE === 'true') fail('connection closed');
} else if (args[0] === 's3' && args[1] === 'cp') {
  const target = path.join(root, args[3].replace(/^s3:\/\/[^/]+\//, ''));
  write(target, fs.readFileSync(args[2]));
} else if (args[0] === 'ecr' && args[1] === 'describe-images') {
  if (process.env.FAIL_SERVICE === 'true') fail('(AccessDenied)');
  if (value('--image-ids').startsWith('imageTag=') && !fs.existsSync(path.join(root,'image-pushed'))) fail('(ImageNotFoundException)');
  console.log('${DIGEST}');
} else if (args[0] === 'ecr' && args[1] === 'get-login-password') {
  console.log('fake-password');
} else fail('unexpected AWS command: ' + args.join(' '));
`;

const FAKE_DOCKER = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\n');
if (process.env.FAIL_DOCKER_BUILD === 'true' && args[0] === 'build') process.exit(1);
if (process.env.BUILDER_RACE === 'true' && args[0] === 'buildx') {
  const marker = path.join(process.env.FAKE_STORAGE,'builder-exists');
  if (args[1] === 'inspect' && !fs.existsSync(marker)) process.exit(1);
  if (args[1] === 'create') { fs.writeFileSync(marker,'yes'); process.exit(1); }
}
if (args[0] === 'run') {
  const dir = args.find(arg => arg.endsWith(':/out')).slice(0,-5);
  fs.writeFileSync(path.join(dir,'oxide-tee.eif'),'measured enclave bytes');
  console.log(JSON.stringify({Measurements:{PCR0:'${PCR0}'}}));
} else if (args[0] === 'image') console.log('fake-image-id');
else if (args[0] === 'push') fs.writeFileSync(path.join(process.env.FAKE_STORAGE,'image-pushed'),'yes');
else if (args[0] === 'login') process.stdin.resume();
`;

beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'oxide-artifact-stage-'));
  repo = path.join(work, 'repo');
  storage = path.join(work, 's3');
  mkdirSync(storage);
  mkdirSync(path.join(repo, 'deploy'), { recursive: true });
  for (const name of ['fleet-stage.sh', 'artifact-inputs.mjs', 'build-enclave.sh']) {
    copyFileSync(path.join(ROOT, 'deploy', name), path.join(repo, 'deploy', name));
  }
  put('.dockerignore', readFileSync(path.join(ROOT, '.dockerignore'), 'utf8'));
  put('aztec-toolchain.sh', 'toolchain-pin');
  put('enclave/Dockerfile', `FROM ${PINNED_BASE}\nCOPY yarn-project/tee-enclave /app\n`);
  put('enclave/build.sh', readFileSync(path.join(ROOT, 'enclave/build.sh'), 'utf8'));
  put('enclave/nitro-builder.Dockerfile', 'FROM fixture-nitro');
  put('yarn-project/tee-enclave/src/main.ts', 'enclave source');
  put('enclave/fleet/fleet_boot.sh', 'boot');
  put('enclave/fleet/fleet_attestation.mjs', 'attestation');
  put('enclave/fleet/systemd/fleet.service', 'unit');
  put('enclave/systemd/enclave.service', 'unit');
  for (const kind of ['proxy', 'router', 'registrar']) {
    put(`yarn-project/tee-${kind}/Dockerfile`, `FROM fixture\nCOPY yarn-project/tee-${kind}/src /app\n`);
    put(`yarn-project/tee-${kind}/src/main.ts`, `${kind} source`);
  }
  const bin = path.join(work, 'bin');
  mkdirSync(bin);
  for (const [name, script] of [
    ['aws', FAKE_AWS],
    ['docker', FAKE_DOCKER],
  ]) {
    writeFileSync(path.join(bin, name), script);
    chmodSync(path.join(bin, name), 0o755);
  }
  env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_STORAGE: storage,
    FAKE_LOG: path.join(work, 'aws.log'),
    FAKE_DOCKER_LOG: path.join(work, 'docker.log'),
    VERSION: 'v-test',
    PORTAL_ADDRESS: '0x01',
    L2_TOKEN_ADDRESS: '0x02',
    L1_CHAIN_ID: '1',
    ROLLUP_VERSION: '2',
    EIF_BUCKET: 'fixture-bucket',
    ENCLAVE_ARTIFACT: '',
  };
  for (const kind of ['PROXY', 'ROUTER', 'REGISTRAR']) {
    env[`${kind}_URI`] = `fixture.test/${kind.toLowerCase()}`;
    env[`${kind}_IMAGE`] = `${env[`${kind}_URI`]}@${DIGEST}`;
  }
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

describe('artifact input identities', () => {
  test('service source, boot code and labels do not change the enclave identity', () => {
    const original = snapshot();
    put('yarn-project/tee-router/src/main.ts', 'changed router');
    put('enclave/fleet/fleet_boot.sh', 'changed boot');
    expect(snapshot('enclave', { VERSION: 'another-label' })).toBe(original);
    put('yarn-project/tee-enclave/dest/main.js', 'generated output');
    expect(snapshot()).toBe(original);
  });

  test.each(['PORTAL_ADDRESS', 'L2_TOKEN_ADDRESS', 'L1_CHAIN_ID', 'ROLLUP_VERSION'])(
    '%s changes the enclave identity',
    name => {
      expect(snapshot('enclave', { [name]: 'different' })).not.toBe(snapshot());
    },
  );

  test('a shared dependency input changes the enclave identity', () => {
    put('yarn-project/yarn.lock', 'dependency pin');
    put(
      'enclave/Dockerfile',
      `FROM ${PINNED_BASE}\nCOPY yarn-project/tee-enclave /app\nCOPY yarn-project/yarn.lock /repo/yarn.lock\n`,
    );
    const original = snapshot();
    put('yarn-project/yarn.lock', 'new dependency pin');
    expect(snapshot()).not.toBe(original);
  });

  test('the copied source survives later checkout edits', () => {
    const destination = path.join(work, 'source-snapshot');
    execFileSync('node', [path.join(repo, 'deploy/artifact-inputs.mjs'), 'enclave', destination], { env });
    put('yarn-project/tee-enclave/src/main.ts', 'later edit');
    expect(readFileSync(path.join(destination, 'yarn-project/tee-enclave/src/main.ts'), 'utf8')).toBe('enclave source');
  });

  test('a build recipe change changes the artifact identities', () => {
    const enclave = snapshot();
    const bundle = snapshot('bundle');
    put('deploy/fleet-stage.sh', readFileSync(path.join(repo, 'deploy/fleet-stage.sh'), 'utf8') + '\ntrue\n');
    expect(snapshot()).not.toBe(enclave);
    expect(snapshot('bundle')).not.toBe(bundle);
  });

  test('source bytes, executable mode and toolchain pins change the enclave identity', () => {
    const original = snapshot();
    chmodSync(path.join(repo, 'yarn-project/tee-enclave/src/main.ts'), 0o755);
    const executable = snapshot();
    expect(executable).not.toBe(original);
    put('yarn-project/tee-enclave/src/main.ts', 'changed enclave');
    const changed = snapshot();
    expect(changed).not.toBe(executable);
    put('aztec-toolchain.sh', 'new pin');
    expect(snapshot()).not.toBe(changed);
  });

  test('an unsupported input instruction fails before any cloud call', () => {
    put('enclave/Dockerfile', `FROM ${PINNED_BASE}\nADD remote /app\n`);
    expect(stage().status).not.toBe(0);
    expect(objects()).toEqual([]);
  });

  test('an enclave base image without a digest fails before any cloud call', () => {
    put('enclave/Dockerfile', 'FROM fixture\nCOPY yarn-project/tee-enclave /app\n');
    expect(stage().status).not.toBe(0);
    expect(objects()).toEqual([]);
  });
});

describe('fleet stage cache and recovery', () => {
  test('force and a service change retain the stored EIF without Docker builds', () => {
    const first = successfulStage();
    writeFileSync(env.FAKE_DOCKER_LOG!, '');
    put('yarn-project/tee-router/src/main.ts', 'changed router');
    const second = successfulStage({ FORCE: 'true' });
    expect(second).toEqual(first);
    expect(readFileSync(env.FAKE_DOCKER_LOG!, 'utf8')).toBe('');
  });

  test('a service build after an enclave cache hit does not rebuild the EIF', () => {
    const first = successfulStage();
    writeFileSync(env.FAKE_DOCKER_LOG!, '');
    const second = successfulStage({ ROUTER_IMAGE: '' });
    expect(second.eifS3Key).toBe(first.eifS3Key);
    const calls = readFileSync(env.FAKE_DOCKER_LOG!, 'utf8');
    expect(calls).toContain('tee-router/Dockerfile');
    expect(calls).not.toContain('build-enclave');
  });

  test('a failed service stage resumes from the published EIF', () => {
    expect(stage({ FAIL_SERVICE: 'true' }).status).not.toBe(0);
    writeFileSync(env.FAKE_DOCKER_LOG!, '');
    successfulStage();
    expect(readFileSync(env.FAKE_DOCKER_LOG!, 'utf8')).toBe('');
  });

  test.each(['hash', 'build'])('a failed service %s stops before an image push', failure => {
    successfulStage();
    writeFileSync(env.FAKE_DOCKER_LOG!, '');
    if (failure === 'hash') {
      put('yarn-project/tee-router/Dockerfile', 'FROM fixture\nADD remote /app\n');
    }
    expect(stage({ ROUTER_IMAGE: '', FAIL_DOCKER_BUILD: failure === 'build' ? 'true' : '' }).status).not.toBe(0);
    expect(readFileSync(env.FAKE_DOCKER_LOG!, 'utf8')).not.toContain('push');
  });

  test('a lost index-write response reads the published artifact', () => {
    expect(successfulStage({ LOST_RESPONSE: 'true' }).pcr0).toBe(PCR0);
  });

  test('a concurrent Buildx builder creation completes after the second inspect', () => {
    expect(successfulStage({ BUILDER_RACE: 'true' }).pcr0).toBe(PCR0);
  });

  test('a competing publisher wins even when its EIF bytes differ', () => {
    successfulStage();
    const indexKey = objects().find(key => key.endsWith('/artifact.json'))!;
    const winner = JSON.parse(readFileSync(path.join(storage, indexKey), 'utf8')) as Record<string, string>;
    winner.eifSha256 = createHash('sha256').update('other build').digest('hex');
    winner.pcr0 = 'd'.repeat(96);
    winner.eifS3Key = `artifacts/enclave/${winner.eifSha256}/oxide-tee.eif`;
    winner.measurementsS3Key = `artifacts/enclave/${winner.eifSha256}/measurements.json`;
    mkdirSync(path.dirname(path.join(storage, winner.eifS3Key)), { recursive: true });
    writeFileSync(path.join(storage, winner.eifS3Key), 'other build');
    writeFileSync(
      path.join(storage, winner.measurementsS3Key),
      JSON.stringify({ Measurements: { PCR0: winner.pcr0 } }),
    );
    rmSync(path.join(storage, indexKey));
    const result = successfulStage({ RACE_ARTIFACT: JSON.stringify(winner) });
    expect(result.eifSha256).toBe(winner.eifSha256);
    expect(result.pcr0).toBe(winner.pcr0);
  });

  test.each(['measurements', 'pcr0', 'eif', 'index', 'bytes', 'bundle'])('a broken %s refuses a rebuild', broken => {
    const result = successfulStage();
    const indexKey = objects().find(key => key.endsWith('/artifact.json'))!;
    if (broken === 'measurements') {
      rmSync(path.join(storage, result.eifS3Key.replace('oxide-tee.eif', 'measurements.json')));
    }
    if (broken === 'pcr0') {
      writeFileSync(
        path.join(storage, result.eifS3Key.replace('oxide-tee.eif', 'measurements.json')),
        JSON.stringify({ Measurements: { PCR0: 'e'.repeat(96) } }),
      );
    }
    if (broken === 'eif') {
      rmSync(path.join(storage, result.eifS3Key));
    }
    if (broken === 'index') {
      writeFileSync(path.join(storage, indexKey), '{}');
    }
    if (broken === 'bytes') {
      writeFileSync(path.join(storage, result.eifS3Key), 'corrupt bytes');
    }
    if (broken === 'bundle') {
      writeFileSync(path.join(storage, result.bundleS3Key), 'corrupt bundle');
    }
    writeFileSync(env.FAKE_DOCKER_LOG!, '');
    expect(stage().status).not.toBe(0);
    expect(readFileSync(env.FAKE_DOCKER_LOG!, 'utf8')).toBe('');
  });

  test('a mutable service reference fails before an upload', () => {
    expect(stage({ ROUTER_IMAGE: 'fixture.test/router:latest' }).status).not.toBe(0);
    expect(objects()).toEqual([]);
  });

  test('denied cache access fails before a build or upload', () => {
    expect(stage({ DENY_CACHE: 'true' }).status).not.toBe(0);
    expect(objects()).toEqual([]);
  });

  test('an explicit legacy artifact completes without a source-hash claim or rebuild', () => {
    const legacy = {
      schema: 1,
      pcr0: PCR0,
      eifSha256: createHash('sha256').update('legacy EIF').digest('hex'),
      eifS3Key: 'versions/v9/old-tag/oxide-tee.eif',
      measurementsS3Key: 'versions/v9/old-tag/measurements.json',
    };
    mkdirSync(path.dirname(path.join(storage, legacy.eifS3Key)), { recursive: true });
    writeFileSync(path.join(storage, legacy.eifS3Key), 'legacy EIF');
    writeFileSync(path.join(storage, legacy.measurementsS3Key), JSON.stringify({ Measurements: { PCR0 } }));
    const result = successfulStage({ ENCLAVE_ARTIFACT: JSON.stringify(legacy) });
    expect(result.eifS3Key).toBe(legacy.eifS3Key);
    expect(objects().some(key => key.includes('enclave-inputs'))).toBe(false);
  });
});
