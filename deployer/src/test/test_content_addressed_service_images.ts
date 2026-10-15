import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const resolverBuild = path.join(root, 'deployer/bash/resolver/build_resolver_image.sh');
const relayerBuild = path.join(root, 'deployer/bash/relayer/build_relayer_image.sh');
const imageId = `sha256:${'a'.repeat(64)}`;
const localId = `sha256:${'b'.repeat(64)}`;
const digest = `sha256:${'c'.repeat(64)}`;
const region = 'eu-west-2';

const fakeGit = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('rev-parse')) console.log(process.env.FAKE_COMMIT);
else if (!args.includes('status')) process.exit(2);
`;

const fakeDocker = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_DOCKER_LOG) appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'buildx' && args[1] === 'build') {
  if (args.includes('--build-arg')) process.exit(3);
  writeFileSync(args[args.indexOf('--iidfile') + 1], process.env.FAKE_IMAGE_ID + '\\n');
  writeFileSync(args[args.indexOf('--metadata-file') + 1], JSON.stringify({
    'containerimage.config.digest': process.env.FAKE_IMAGE_ID,
    'containerimage.digest': process.env.FAKE_DIGEST,
  }));
} else if (args[0] === 'image' && args[1] === 'inspect') {
  if (args.join(' ').includes('org.opencontainers.image.revision')) process.exit(4);
  console.log(process.env.FAKE_LOCAL_ID);
} else if (!['run', 'tag', 'push', 'login'].includes(args[0])) process.exit(2);
`;

const fakeAws = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== 'ecr') process.exit(2);
if (args[1] === 'describe-repositories') {
  console.log(JSON.stringify({ repositories: [{
    repositoryUri: process.env.FAKE_REPOSITORY,
    imageTagMutability: 'IMMUTABLE',
  }] }));
} else if (args[1] === 'batch-get-image') {
  console.log(JSON.stringify({ images: [{
    imageId: { imageDigest: process.env.FAKE_DIGEST },
    imageManifest: JSON.stringify({ schemaVersion: 2, config: { digest: process.env.FAKE_IMAGE_ID } }),
  }], failures: [] }));
} else process.exit(2);
`;

function executable(directory: string, name: string, source: string): void {
  writeFileSync(path.join(directory, name), source, { mode: 0o755 });
}

function environment(bin: string, commit: string, repository: string, log: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    AWS_REGION: region,
    FAKE_COMMIT: commit,
    FAKE_IMAGE_ID: imageId,
    FAKE_LOCAL_ID: localId,
    FAKE_DIGEST: digest,
    FAKE_REPOSITORY: repository,
    FAKE_DOCKER_LOG: log,
    IMAGE_BUILD_CACHE_REPOSITORY: 'example.invalid/oxide-build-cache',
  };
}

test('resolver and relayer deployment images keep commit provenance outside image bytes', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-content-images-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  mkdirSync(bin);
  executable(bin, 'git', fakeGit);
  executable(bin, 'docker', fakeDocker);
  executable(bin, 'aws', fakeAws);
  for (const tool of ['corepack', 'aztec', 'aztec-nargo']) executable(bin, tool, '#!/bin/sh\nexit 0\n');

  const commits = ['1'.repeat(40), '2'.repeat(40)];
  const resolverRepository = `123456789012.dkr.ecr.${region}.amazonaws.com/oxide-resolver`;
  const relayerRepository = `123456789012.dkr.ecr.${region}.amazonaws.com/oxide-relayer`;
  const resolverImages: string[] = [];
  const relayerImages: string[] = [];

  for (const [index, commit] of commits.entries()) {
    const log = path.join(directory, `docker-${index}.jsonl`);
    const resolverBuildFile = path.join(directory, `resolver-build-${index}.json`);
    const resolverEnv = environment(bin, commit, resolverRepository, log);
    const builtResolver = spawnSync('/bin/bash', [resolverBuild, resolverBuildFile], {
      cwd: root,
      env: resolverEnv,
      encoding: 'utf8',
    });
    assert.equal(builtResolver.status, 0, builtResolver.stderr);
    assert.equal(
      existsSync(resolverBuildFile),
      true,
      `resolver build receipt missing; stdout=${builtResolver.stdout} stderr=${builtResolver.stderr}`,
    );
    const resolverReceipt = JSON.parse(readFileSync(resolverBuildFile, 'utf8'));
    assert.equal(resolverReceipt.sourceCommit, commit);
    assert.equal(resolverReceipt.imageId, imageId);

    const resolverImageFile = path.join(directory, `resolver-image-${index}.json`);
    const publishedResolver = spawnSync(
      process.execPath,
      [cli, 'publish_resolver_image', resolverBuildFile, resolverRepository, `run-${index}`, resolverImageFile],
      { cwd: root, env: resolverEnv, encoding: 'utf8' },
    );
    assert.equal(publishedResolver.status, 0, publishedResolver.stderr);
    resolverImages.push(JSON.parse(readFileSync(resolverImageFile, 'utf8')).image);

    const relayerOut = path.join(directory, `relayer-${index}`);
    mkdirSync(relayerOut);
    const relayerEnv = environment(bin, commit, relayerRepository, log);
    const builtRelayer = spawnSync('/bin/bash', [relayerBuild, relayerOut, '--dependencies-ready'], {
      cwd: root,
      env: relayerEnv,
      encoding: 'utf8',
    });
    assert.equal(builtRelayer.status, 0, builtRelayer.stderr);
    const relayerReceipt = JSON.parse(readFileSync(path.join(relayerOut, 'relayer-build.json'), 'utf8'));
    assert.equal(relayerReceipt.sourceCommit, commit);
    assert.equal(relayerReceipt.imageId, imageId);
    writeFileSync(
      path.join(relayerOut, 'foundation-outputs.json'),
      JSON.stringify({ repository_url: { value: relayerRepository }, aws_region: { value: region } }),
    );
    const publishedRelayer = spawnSync(process.execPath, [cli, 'relayer_publish_image', relayerOut], {
      cwd: root,
      env: relayerEnv,
      encoding: 'utf8',
    });
    assert.equal(publishedRelayer.status, 0, publishedRelayer.stderr);
    relayerImages.push(JSON.parse(readFileSync(path.join(relayerOut, 'relayer-image.json'), 'utf8')).image);

    const dockerCalls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as string[]);
    assert.equal(dockerCalls.some(args => args.includes('--build-arg')), false);
  }

  assert.deepEqual(resolverImages, [`${resolverRepository}@${digest}`, `${resolverRepository}@${digest}`]);
  assert.deepEqual(relayerImages, [`${relayerRepository}@${digest}`, `${relayerRepository}@${digest}`]);

  const resolverDockerfile = readFileSync(path.join(root, 'yarn-project/resolver-service/Dockerfile'), 'utf8');
  assert.doesNotMatch(resolverDockerfile, /SOURCE_COMMIT|org\.opencontainers\.image\.revision/);
  const releaseWorkflow = readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.match(releaseWorkflow, /--build-arg "OXIDE_RELAYER_VERSION=\$VERSION"/);
  assert.match(releaseWorkflow, /--build-arg "GIT_SHA=\$GITHUB_SHA"/);
});
