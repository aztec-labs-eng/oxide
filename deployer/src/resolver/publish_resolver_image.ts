import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { cleanCommit, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';

const digestPattern = /^sha256:[a-f0-9]{64}$/;

function aws(args: string[]): Record<string, unknown> {
  return record(
    parseJson(run('aws', [...args, '--output', 'json', '--no-cli-pager']).stdout, 'AWS response'),
    'AWS response',
  );
}

function remoteImage(repository: string, tag: string): { digest: string; configDigest: string } | undefined {
  const response = aws(['ecr', 'batch-get-image', '--repository-name', repository, '--image-ids', `imageTag=${tag}`]);
  const images = response.images;
  const failures = response.failures;
  requireValue(Array.isArray(images) && Array.isArray(failures), 'invalid ECR image response');

  if (images.length === 0) {
    requireValue(
      failures.length === 1 && record(failures[0], 'ECR failure').failureCode === 'ImageNotFound',
      'ECR image lookup failed',
    );
    return undefined;
  }

  requireValue(images.length === 1 && failures.length === 0, 'ambiguous ECR image response');
  const image = record(images[0], 'ECR image');
  const imageId = record(image.imageId, 'ECR image ID');
  const manifest = record(
    parseJson(stringField(image.imageManifest, 'image manifest'), 'image manifest'),
    'image manifest',
  );
  const config = record(manifest.config, 'image manifest config');

  return {
    digest: stringField(imageId.imageDigest, 'image digest', digestPattern),
    configDigest: stringField(config.digest, 'config digest', digestPattern),
  };
}

export function publishResolverImage(args: string[]): void {
  const [buildFile, repositoryUri, tag, outputFile, ...extra] = args;
  requireValue(
    buildFile && repositoryUri && tag && outputFile && extra.length === 0,
    'usage: publish_resolver_image BUILD_JSON ECR_REPOSITORY_URI TAG OUTPUT_JSON',
  );
  requireValue(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(tag), 'invalid ECR tag');

  const region = stringField(process.env.AWS_REGION, 'AWS_REGION');
  const repositoryMatch = /^([0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com)\/([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/.exec(
    repositoryUri,
  );
  requireValue(repositoryMatch && repositoryMatch[2] === region, 'ECR repository region does not match AWS_REGION');
  const registry = repositoryMatch[1]!;
  const repository = repositoryMatch[3]!;

  const build = record(parseJson(readFileSync(buildFile), 'resolver image build'), 'resolver image build');
  const sourceCommit = stringField(build.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  const localTag = stringField(build.tag, 'local image tag');
  const imageId = stringField(build.imageId, 'local image ID', digestPattern);
  const configDigest = stringField(build.configDigest, 'local image config digest', digestPattern);
  const localId = stringField(build.localId, 'local image ID', digestPattern);
  requireValue(imageId === configDigest, 'BuildKit image ID differs from config digest');
  requireValue(localTag === `oxide-resolver:build-${sourceCommit}`, 'unexpected local image tag');
  requireValue(cleanCommit() === sourceCommit, 'resolver image was built from another source commit');
  requireValue(
    run('docker', ['image', 'inspect', localTag, '--format', '{{.Id}}']).stdout.trim() === localId,
    'local Docker image changed after build',
  );
  requireValue(
    run('docker', [
      'image',
      'inspect',
      localTag,
      '--format',
      '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    ]).stdout.trim() === sourceCommit,
    'resolver image source label does not match',
  );

  const repositories = aws(['ecr', 'describe-repositories', '--repository-names', repository]).repositories;
  requireValue(Array.isArray(repositories) && repositories.length === 1, 'ECR repository was not found');
  const description = record(repositories[0], 'ECR repository');
  requireValue(description.repositoryUri === repositoryUri, 'ECR repository URI mismatch');
  requireValue(description.imageTagMutability === 'IMMUTABLE', 'ECR repository must have immutable tags');

  let remote = remoteImage(repository, tag);
  if (!remote) {
    const password = run('aws', ['ecr', 'get-login-password', '--region', region]).stdout;
    const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry], {
      input: password,
      encoding: 'utf8',
    });
    requireValue(!login.error && login.status === 0, 'Docker ECR login failed');

    run('docker', ['tag', localTag, `${repositoryUri}:${tag}`]);
    run('docker', ['push', `${repositoryUri}:${tag}`], { inherit: true });
    remote = remoteImage(repository, tag);
  }

  requireValue(remote?.configDigest === configDigest, 'published image differs from the local build');
  mkdirSync(path.dirname(path.resolve(outputFile)), { recursive: true });
  writeFileSync(
    outputFile,
    `${JSON.stringify(
      {
        sourceCommit,
        repository: repositoryUri,
        tag,
        digest: remote.digest,
        image: `${repositoryUri}@${remote.digest}`,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}
