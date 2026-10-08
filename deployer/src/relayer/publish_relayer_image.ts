import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanCommit, parseJson, record, requireValue, run } from '../lib/commands.js';
import { type Config, type Json, aws, field, outputValue, save } from './common.js';

const digestPattern = /^sha256:[a-f0-9]{64}$/;

export function publishRelayerImage(args: string[]): void {
  requireValue(args.length === 1, 'usage: relayer_publish_image OUT_DIR');
  const out = path.resolve(args[0]!);
  const build = record(parseJson(readFileSync(path.join(out, 'relayer-build.json')), 'relayer build'), 'relayer build');
  const foundation = record(
    parseJson(readFileSync(path.join(out, 'foundation-outputs.json')), 'relayer foundation outputs'),
    'relayer foundation outputs',
  );
  const commit = field(build.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  const tagLocal = field(build.tag, 'local tag');
  const imageId = field(build.imageId, 'image ID', digestPattern);
  const configDigest = field(build.configDigest, 'image config digest', digestPattern);
  const localId = field(build.localId, 'local image ID', digestPattern);
  requireValue(imageId === configDigest, 'BuildKit image ID differs from config digest');
  const repositoryUri = field(outputValue(foundation, 'repository_url'), 'repository URI');
  requireValue(tagLocal === 'oxide-relayer:build-' + commit, 'unexpected relayer build tag');
  requireValue(cleanCommit() === commit, 'source commit changed since build');
  requireValue(
    run('docker', ['image', 'inspect', tagLocal, '--format', '{{.Id}}']).stdout.trim() === localId,
    'local image changed since build',
  );
  requireValue(
    run('docker', [
      'image',
      'inspect',
      tagLocal,
      '--format',
      '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    ]).stdout.trim() === commit,
    'image source label differs',
  );
  const match = /^([0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com)\/([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/.exec(
    repositoryUri,
  );
  requireValue(match, 'invalid ECR repository URI');
  const [, registry, region, repository] = match;
  requireValue(region === outputValue(foundation, 'aws_region'), 'ECR region differs from foundation');
  const config = { aws_region: region } as Config;
  const repos = aws(config, ['ecr', 'describe-repositories', '--repository-names', repository!]).repositories;
  requireValue(Array.isArray(repos) && repos.length === 1, 'ECR repository missing');
  const description = record(repos[0], 'ECR repository');
  requireValue(
    description.repositoryUri === repositoryUri && description.imageTagMutability === 'IMMUTABLE',
    'ECR repository must be immutable and match foundation',
  );
  const tag = commit + '-' + (process.env.GITHUB_RUN_ID ?? 'local') + '-' + (process.env.GITHUB_RUN_ATTEMPT ?? '1');
  const remoteImage = (): Json | undefined => {
    const response = aws(config, [
      'ecr',
      'batch-get-image',
      '--repository-name',
      repository!,
      '--image-ids',
      'imageTag=' + tag,
    ]);
    const images = response.images;
    requireValue(Array.isArray(images) && images.length <= 1, 'ambiguous ECR image response');
    if (images.length === 0) {
      const failures = response.failures;
      requireValue(
        Array.isArray(failures) &&
          failures.length === 1 &&
          record(failures[0], 'ECR failure').failureCode === 'ImageNotFound',
        'ECR lookup failed',
      );
      return undefined;
    }
    return record(images[0], 'ECR image');
  };
  let remote = remoteImage();
  if (!remote) {
    const password = run('aws', ['ecr', 'get-login-password', '--region', region!]).stdout;
    const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry!], {
      input: password,
      encoding: 'utf8',
    });
    requireValue(!login.error && login.status === 0, 'Docker ECR login failed');
    run('docker', ['tag', tagLocal, repositoryUri + ':' + tag]);
    run('docker', ['push', repositoryUri + ':' + tag], { inherit: true });
    remote = remoteImage();
  }
  requireValue(remote, 'published ECR image missing');
  const digest = field(record(remote.imageId, 'ECR image ID').imageDigest, 'ECR image digest', digestPattern);
  const manifest = record(
    parseJson(field(remote.imageManifest, 'ECR image manifest'), 'ECR image manifest'),
    'ECR image manifest',
  );
  const remoteConfigDigest = field(
    record(manifest.config, 'image config').digest,
    'ECR image config digest',
    digestPattern,
  );
  requireValue(remoteConfigDigest === configDigest, 'published image differs from local build');
  save(path.join(out, 'relayer-image.json'), {
    sourceCommit: commit,
    repository: repositoryUri,
    tag,
    digest,
    image: repositoryUri + '@' + digest,
  });
}
