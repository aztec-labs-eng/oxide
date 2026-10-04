import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const commit = 'a'.repeat(40);
const imageId = `sha256:${'b'.repeat(64)}`;
const configDigest = imageId;
const localId = `sha256:${'c'.repeat(64)}`;
const digest = `sha256:${'d'.repeat(64)}`;
const repository = '123456789012.dkr.ecr.eu-west-2.amazonaws.com/oxide-tee-registrar';

const fakeGit = `#!/usr/bin/env node
if (process.argv[2] === 'rev-parse') console.log(process.env.FAKE_COMMIT);
else if (process.argv[2] !== 'status') process.exit(2);
`;
const fakeDocker = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'buildx' && args[1] === 'build') {
  writeFileSync(args[args.indexOf('--iidfile') + 1], process.env.FAKE_IMAGE_ID + '\\n');
  const metadata = { 'containerimage.digest': process.env.FAKE_MANIFEST_DIGEST };
  if (!process.env.FAKE_OMIT_CONFIG_DIGEST) {
    metadata['containerimage.config.digest'] = process.env.FAKE_CONFIG_DIGEST;
  }
  writeFileSync(args[args.indexOf('--metadata-file') + 1],
    JSON.stringify(metadata));
} else if (args[0] === 'image' && args[1] === 'inspect') {
  console.log(args.at(-1) === '{{.Id}}' ? process.env.FAKE_LOCAL_ID : process.env.FAKE_COMMIT);
} else if (args[0] === 'image' && args[1] === 'save') {
  const archive = spawnSync('tar', ['-cf', '-', '-C', process.env.FAKE_SAVE_DIR, 'manifest.json']);
  if (archive.status !== 0) process.exit(archive.status ?? 1);
  process.stdout.write(archive.stdout);
} else if (args[0] === 'push') {
  writeFileSync(process.env.FAKE_PUSH_STATE, 'pushed');
} else if (!['tag', 'login'].includes(args[0])) process.exit(2);
`;
const fakeAws = `#!/usr/bin/env node
import { existsSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'ecr') process.exit(2);
if (args[1] === 'describe-repositories') {
  console.log(JSON.stringify({ repositories: [{ repositoryUri: process.env.FAKE_REPOSITORY,
    imageTagMutability: 'IMMUTABLE' }] }));
} else if (args[1] === 'batch-get-image') {
  const image = existsSync(process.env.FAKE_PUSH_STATE) ? [{
    imageId: { imageDigest: process.env.FAKE_DIGEST },
    imageManifest: JSON.stringify({ schemaVersion: 2,
      config: { digest: process.env.FAKE_REMOTE_CONFIG_DIGEST ?? process.env.FAKE_CONFIG_DIGEST } }),
  }] : [];
  console.log(JSON.stringify({ images: image, failures: [] }));
} else if (args[1] === 'get-login-password') console.log('fake-password');
else process.exit(2);
`;

test('builds and publishes a source-labelled service image by immutable digest', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-image-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  mkdirSync(bin);
  for (const [name, content] of Object.entries({ git: fakeGit, docker: fakeDocker, aws: fakeAws })) {
    writeFileSync(path.join(bin, name), content, { mode: 0o755 });
  }
  const saveDir = path.join(directory, 'image-save');
  mkdirSync(saveDir);
  writeFileSync(
    path.join(saveDir, 'manifest.json'),
    JSON.stringify([{ Config: `${configDigest.slice('sha256:'.length)}.json` }]),
  );
  const receiptPath = path.join(directory, 'build.json');
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    FAKE_COMMIT: commit,
    FAKE_IMAGE_ID: imageId,
    FAKE_CONFIG_DIGEST: configDigest,
    FAKE_MANIFEST_DIGEST: digest,
    FAKE_LOCAL_ID: localId,
    FAKE_SAVE_DIR: saveDir,
    FAKE_DIGEST: digest,
    FAKE_REPOSITORY: repository,
    FAKE_PUSH_STATE: path.join(directory, 'pushed'),
  };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });

  const build = invoke('build_tee_service_image', 'registrar', receiptPath);
  assert.equal(build.status, 0, build.stderr);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.sourceCommit, commit);
  assert.equal(receipt.imageId, imageId);
  assert.equal(receipt.configDigest, configDigest);
  assert.equal(receipt.localId, localId);

  const publish = invoke('publish_tee_service_image', receiptPath, repository, 'release-one');
  assert.equal(publish.status, 0, publish.stderr);
  const published = JSON.parse(publish.stdout);
  assert.equal(published.sourceCommit, commit);
  assert.equal(published.image, `${repository}@${digest}`);
  assert.equal(
    invoke('publish_tee_service_image', receiptPath, repository, 'release-one').status,
    0,
    'an existing immutable tag with the same image should be reusable',
  );
  const wrongConfig = spawnSync(
    process.execPath,
    [cli, 'publish_tee_service_image', receiptPath, repository, 'release-one'],
    {
      env: { ...env, FAKE_REMOTE_CONFIG_DIGEST: digest },
      encoding: 'utf8',
    },
  );
  assert.notEqual(wrongConfig.status, 0, 'a different ECR config must be rejected');

  const fallbackEnv = { ...env, FAKE_IMAGE_ID: digest, FAKE_OMIT_CONFIG_DIGEST: '1' };
  const fallbackReceiptPath = path.join(directory, 'fallback-build.json');
  const fallbackBuild = spawnSync(
    process.execPath,
    [cli, 'build_tee_service_image', 'registrar', fallbackReceiptPath],
    { env: fallbackEnv, encoding: 'utf8' },
  );
  assert.equal(fallbackBuild.status, 0, fallbackBuild.stderr);
  const fallbackReceipt = JSON.parse(readFileSync(fallbackReceiptPath, 'utf8'));
  assert.equal(fallbackReceipt.imageId, configDigest);
  assert.equal(fallbackReceipt.configDigest, configDigest);
  assert.equal(
    spawnSync(process.execPath, [cli, 'publish_tee_service_image', fallbackReceiptPath, repository, 'release-one'], {
      env: fallbackEnv,
      encoding: 'utf8',
    }).status,
    0,
    'a build without config metadata must still match the image in ECR',
  );

  const badBuild = spawnSync(
    process.execPath,
    [cli, 'build_tee_service_image', 'registrar', path.join(directory, 'bad-build.json')],
    { env: { ...fallbackEnv, FAKE_IMAGE_ID: imageId }, encoding: 'utf8' },
  );
  assert.notEqual(badBuild.status, 0, 'a build ID differing from its manifest must be rejected');
});
