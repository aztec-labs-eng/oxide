import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanCommit, hex40, hex64, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { publishCatalogJson } from '../lib/s3_catalog_store.js';

type Service = 'registrar' | 'router';
type BuildReceipt = {
  service: Service;
  sourceCommit: string;
  localTag: string;
  imageId: string;
  configDigest: string;
  localId: string;
};

function serviceName(value: unknown): Service {
  requireValue(value === 'registrar' || value === 'router', 'service must be registrar or router');
  return value;
}

function parseBuildReceipt(value: unknown): BuildReceipt {
  const r = record(value, 'TEE service image build receipt');
  const service = serviceName(r.service);
  const sourceCommit = stringField(r.sourceCommit, 'sourceCommit', hex40);
  const localTag = stringField(r.localTag, 'localTag');
  requireValue(localTag === `oxide-tee-${service}:release-${sourceCommit}`, 'invalid local image tag');
  return {
    service,
    sourceCommit,
    localTag,
    imageId: stringField(r.imageId, 'imageId', /^sha256:[a-f0-9]{64}$/),
    configDigest: stringField(r.configDigest, 'configDigest', /^sha256:[a-f0-9]{64}$/),
    localId: stringField(r.localId, 'localId', /^sha256:[a-f0-9]{64}$/),
  };
}

function imageId(tag: string): string {
  return run('docker', ['image', 'inspect', tag, '--format', '{{.Id}}']).stdout.trim();
}

function imageRevision(tag: string): string {
  return run('docker', [
    'image',
    'inspect',
    tag,
    '--format',
    '{{index .Config.Labels "org.opencontainers.image.revision"}}',
  ]).stdout.trim();
}

function buildCacheArgs(service: Service): string[] {
  const repository = process.env.IMAGE_BUILD_CACHE_REPOSITORY;
  if (!repository) return [];
  ecrRepository(repository, deployEnvironment().region);
  const ref = `${repository}:tee-${service}`;
  return [
    '--cache-from',
    `type=registry,ref=${ref}`,
    '--cache-to',
    `type=registry,ref=${ref},mode=max,oci-mediatypes=true,image-manifest=true,ignore-error=true`,
  ];
}

export function buildTeeServiceImage(args: string[]): void {
  const [serviceArg, receiptFile, ...extra] = args;
  requireValue(
    serviceArg && receiptFile && extra.length === 0,
    'usage: build_tee_service_image {registrar|router} BUILD_RECEIPT_FILE',
  );
  const service = serviceName(serviceArg);
  requireValue(!existsSync(receiptFile), `build receipt already exists: ${receiptFile}`);
  const sourceCommit = cleanCommit();
  const localTag = `oxide-tee-${service}:release-${sourceCommit}`;
  const staging = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-image-'));
  try {
    const iidFile = path.join(staging, 'image.id');
    const metadataFile = path.join(staging, 'image-metadata.json');
    run(
      'docker',
      [
        'buildx',
        'build',
        '--platform',
        'linux/amd64',
        '--load',
        '--provenance=false',
        '--sbom=false',
        ...buildCacheArgs(service),
        '--file',
        `yarn-project/tee-${service}/Dockerfile`,
        '--iidfile',
        iidFile,
        '--metadata-file',
        metadataFile,
        '--build-arg',
        `SOURCE_COMMIT=${sourceCommit}`,
        '--tag',
        localTag,
        '.',
      ],
      { inherit: true },
    );
    const builtId = readFileSync(iidFile, 'utf8').trim();
    requireValue(/^sha256:[a-f0-9]{64}$/.test(builtId), 'Docker returned an invalid image ID');
    const metadata = record(
      parseJson(readFileSync(metadataFile), 'BuildKit image metadata'),
      'BuildKit image metadata',
    );
    const reportedConfigDigest = metadata['containerimage.config.digest'];
    const configDigest =
      reportedConfigDigest === undefined
        ? stringField(
            run('bash', ['deployer/bash/shared/image_config_digest.sh', localTag]).stdout.trim(),
            'saved image config digest',
            /^sha256:[a-f0-9]{64}$/,
          )
        : stringField(reportedConfigDigest, 'image config digest', /^sha256:[a-f0-9]{64}$/);
    const expectedBuildId =
      reportedConfigDigest === undefined
        ? stringField(metadata['containerimage.digest'], 'image manifest digest', /^sha256:[a-f0-9]{64}$/)
        : configDigest;
    requireValue(builtId === expectedBuildId, 'BuildKit image ID differs from build metadata');
    const localId = stringField(imageId(localTag), 'local image ID', /^sha256:[a-f0-9]{64}$/);
    requireValue(imageRevision(localTag) === sourceCommit, 'loaded Docker image has wrong source revision');
    mkdirSync(path.dirname(path.resolve(receiptFile)), { recursive: true });
    writeFileSync(
      receiptFile,
      `${JSON.stringify({ service, sourceCommit, localTag, imageId: configDigest, configDigest, localId }, null, 2)}\n`,
      { flag: 'wx' },
    );
    console.error(`Built ${service} image ${localTag} (${configDigest})`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function ecrRepository(value: string, region: string): { uri: string; registry: string; name: string } {
  const match = /^([0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com)\/([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/.exec(value);
  requireValue(match && match[2] === region, 'expected an ECR repository URI in the selected region');
  return { uri: value, registry: match[1]!, name: match[3]! };
}

function remoteImage(
  region: string,
  repository: string,
  tag: string,
): { digest: string; configDigest: string } | undefined {
  const response = record(
    parseJson(
      run('aws', [
        'ecr',
        'batch-get-image',
        '--repository-name',
        repository,
        '--image-ids',
        `imageTag=${tag}`,
        '--region',
        region,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'ECR image response',
    ),
    'ECR image response',
  );
  const images = response.images;
  requireValue(Array.isArray(images), 'ECR returned no images array');
  const failures = response.failures;
  requireValue(Array.isArray(failures), 'ECR returned no failures array');
  for (const value of failures) {
    const failure = record(value, 'ECR image lookup failure');
    requireValue(failure.failureCode === 'ImageNotFound', `ECR image lookup failed: ${String(failure.failureCode)}`);
  }
  if (images.length === 0) return undefined;
  requireValue(failures.length === 0, 'ECR returned an image and lookup failures');
  requireValue(images.length === 1, 'ECR returned multiple images for one tag');
  const image = record(images[0], 'ECR image');
  const imageIdentity = record(image.imageId, 'ECR image ID');
  const manifest = record(
    parseJson(stringField(image.imageManifest, 'ECR image manifest'), 'ECR image manifest'),
    'ECR image manifest',
  );
  const config = record(manifest.config, 'ECR image config');
  return {
    digest: stringField(imageIdentity.imageDigest, 'ECR image digest', /^sha256:[a-f0-9]{64}$/),
    configDigest: stringField(config.digest, 'ECR image config digest', /^sha256:[a-f0-9]{64}$/),
  };
}

export function publishTeeServiceImage(args: string[]): void {
  const [receiptFile, repositoryArg, tagArg, ...extra] = args;
  requireValue(
    receiptFile && repositoryArg && tagArg && extra.length === 0,
    'usage: publish_tee_service_image BUILD_RECEIPT_FILE ECR_REPOSITORY_URI TAG',
  );
  const { region } = deployEnvironment();
  const tag = stringField(tagArg, 'ECR image tag', /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
  const repository = ecrRepository(repositoryArg, region);
  const receipt = parseBuildReceipt(parseJson(readFileSync(receiptFile), 'TEE service image build receipt'));
  requireValue(cleanCommit() === receipt.sourceCommit, 'image build receipt source commit differs from HEAD');
  requireValue(receipt.imageId === receipt.configDigest, 'BuildKit image ID differs from config digest');
  requireValue(imageId(receipt.localTag) === receipt.localId, 'local image ID differs from build receipt');
  requireValue(imageRevision(receipt.localTag) === receipt.sourceCommit, 'local image has wrong source revision');

  const repositoryDescription = record(
    parseJson(
      run('aws', [
        'ecr',
        'describe-repositories',
        '--repository-names',
        repository.name,
        '--region',
        region,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'ECR repository response',
    ),
    'ECR repository response',
  );
  const repositories = repositoryDescription.repositories;
  requireValue(Array.isArray(repositories) && repositories.length === 1, 'ECR repository was not found');
  const remoteRepository = record(repositories[0], 'ECR repository');
  requireValue(remoteRepository.repositoryUri === repository.uri, 'ECR repository URI differs from input');
  requireValue(remoteRepository.imageTagMutability === 'IMMUTABLE', 'ECR repository must have immutable tags');

  const remoteTag = `${repository.uri}:${tag}`;
  let remote = remoteImage(region, repository.name, tag);
  if (!remote) {
    const password = run('aws', ['ecr', 'get-login-password', '--region', region]).stdout;
    const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', repository.registry], {
      input: password,
      encoding: 'utf8',
      cwd: root,
    });
    requireValue(
      !login.error && login.status === 0,
      `Docker ECR login failed: ${login.error?.message ?? login.stderr?.trim()}`,
    );
    run('docker', ['tag', receipt.localTag, remoteTag]);
    const push = spawnSync('docker', ['push', remoteTag], {
      cwd: root,
      stdio: ['ignore', process.stderr, process.stderr],
    });
    requireValue(
      !push.error && push.status === 0,
      `Docker push failed: ${push.error?.message ?? push.signal ?? push.status}`,
    );
    remote = remoteImage(region, repository.name, tag);
  }
  requireValue(remote?.configDigest === receipt.configDigest, 'ECR image config digest differs from local build');
  requireValue(hex64.test(remote.digest.slice('sha256:'.length)), 'invalid ECR image digest');
  console.log(
    JSON.stringify(
      {
        service: receipt.service,
        sourceCommit: receipt.sourceCommit,
        imageId: receipt.imageId,
        repository: repository.uri,
        tag,
        image: `${repository.uri}@${remote.digest}`,
      },
      null,
      2,
    ),
  );
}

export function publishServiceRecord(args: string[]): void {
  const [imageFile, bucket, ...extra] = args;
  requireValue(imageFile && bucket && extra.length === 0, 'usage: publish_service_record IMAGE_JSON BUCKET');
  const image = record(parseJson(readFileSync(imageFile), 'ECR image receipt'), 'ECR image receipt');
  const service = serviceName(image.service);
  const sourceCommit = stringField(image.sourceCommit, 'sourceCommit', hex40);
  const digestImage = stringField(image.image, 'ECR image', /@sha256:[a-f0-9]{64}$/);
  requireValue(sourceCommit === cleanCommit(), 'service image source differs from checkout');
  const { name: environment, region } = deployEnvironment();
  const repository = ecrRepository(stringField(image.repository, 'ECR repository'), region);
  const tag = stringField(image.tag, 'ECR tag');
  const remote = remoteImage(region, repository.name, tag);
  requireValue(remote && digestImage === `${repository.uri}@${remote.digest}`, 'ECR digest differs from image receipt');
  const ref = publishCatalogJson(bucket, environment, `deployments/service/${service}`, {
    environment,
    service,
    sourceCommit,
    image: digestImage,
  });
  console.log(JSON.stringify(ref, null, 2));
}
