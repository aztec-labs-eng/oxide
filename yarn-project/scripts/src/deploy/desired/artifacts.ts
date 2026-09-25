import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParametersByPathCommand } from '@aws-sdk/client-ssm';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';

import { artifactBuildEnvironment } from './artifact_credentials.js';
import type { DesiredContext } from './context.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { runtimeGeneration } from './spec.js';
import type { ImageSchema } from './spec.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const exec = promisify(execFile);

/** The public relayer releases. A label can pin one of these instead of an image in the environment's ECR. */
export const PUBLIC_RELAYER_REPOSITORY = 'docker.io/azteclabs/oxide-relayer';

/** Returns the repository that a pinned image must come from, or throws when the pin names another repository. */
export function pinnedRepository(kind: ArtifactKind, uri: string, ecrRepositoryUri: string): string {
  for (const repository of kind === 'relayer' ? [ecrRepositoryUri, PUBLIC_RELAYER_REPOSITORY] : [ecrRepositoryUri]) {
    if (uri.startsWith(`${repository}@`)) {
      return repository;
    }
  }
  throw new Error(`Pinned ${kind} image belongs to a different repository.`);
}

/** Reads whether Docker Hub has the public relayer image with this digest. */
async function publicRelayerImageExists(digest: string): Promise<boolean> {
  const name = PUBLIC_RELAYER_REPOSITORY.slice('docker.io/'.length);
  const auth = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${name}:pull`, {
    signal: AbortSignal.timeout(30000),
  });
  if (!auth.ok) {
    throw new Error(`Docker Hub token request failed with HTTP ${auth.status}.`);
  }
  const { token } = (await auth.json()) as { token: string };
  const manifest = await fetch(`https://registry-1.docker.io/v2/${name}/manifests/${digest}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: [
        'application/vnd.oci.image.index.v1+json',
        'application/vnd.oci.image.manifest.v1+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
        'application/vnd.docker.distribution.manifest.v2+json',
      ].join(', '),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (manifest.status === 404) {
    return false;
  }
  if (!manifest.ok) {
    throw new Error(`Docker Hub manifest request failed with HTTP ${manifest.status}.`);
  }
  return true;
}

const EnclaveArtifact = z.strictObject({
  schema: z.literal(1),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  pcr0: z.string().regex(/^[0-9a-fA-F]{96}$/),
  eifSha256: z.string().regex(/^[0-9a-f]{64}$/),
  eifS3Key: z.string(),
  measurementsS3Key: z.string(),
});
export type EnclaveArtifact = z.infer<typeof EnclaveArtifact>;
export type ArtifactKind = 'enclave' | 'bundle' | 'proxy' | 'router' | 'registrar' | 'relayer' | 'resolver' | 'account';

export function sourceHash(kind: ArtifactKind, values: Record<string, string> = {}): string {
  return execFileSync(process.execPath, [path.join(REPO_ROOT, 'deploy/artifact-inputs.mjs'), kind, '-'], {
    env: { ...process.env, ...values },
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  }).trim();
}

export async function readBootstrap(context: DesiredContext) {
  const prefix = `/oxide/${context.spec.environment}/shared/`;
  const values: Record<string, string> = {};
  let token: string | undefined;
  do {
    const response = await context.aws.ssm.send(
      new GetParametersByPathCommand({ Path: prefix, Recursive: true, WithDecryption: false, NextToken: token }),
    );
    for (const param of response.Parameters ?? []) {
      const key = param.Name?.slice(prefix.length);
      if (key && /^(ecr\/|fleet\/|tee-host\/|relayer-host\/|svc-host\/|resolver-gateway\/|otel\/)/.test(key)) {
        if (param.Type !== 'String' || param.Value === undefined) {
          throw new Error(`Bootstrap handle ${key} is not a public String parameter.`);
        }
        values[key] = param.Value;
      }
    }
    token = response.NextToken;
  } while (token);
  if (runtimeGeneration(context.spec)) {
    const generationPrefix = `/oxide/${context.spec.environment}/generations/${runtimeGeneration(context.spec)}/`;
    let next: string | undefined;
    do {
      const response = await context.aws.ssm.send(
        new GetParametersByPathCommand({
          Path: generationPrefix,
          Recursive: true,
          WithDecryption: false,
          NextToken: next,
        }),
      );
      for (const param of response.Parameters ?? []) {
        if (!param.Name || param.Type !== 'String' || param.Value === undefined) {
          throw new Error('A generation bootstrap handle is not a public String parameter.');
        }
        values[`generation/${param.Name.slice(generationPrefix.length)}`] = param.Value;
      }
      next = response.NextToken;
    } while (next);
  }
  return values;
}

function bundleDigest(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oxide-boot-review-'));
  try {
    const bundle = path.join(dir, 'bundle');
    mkdirSync(path.join(bundle, 'systemd'), { recursive: true, mode: 0o755 });
    chmodSync(bundle, 0o755);
    chmodSync(path.join(bundle, 'systemd'), 0o755);
    const copy = (from: string, to: string, mode: number) => {
      copyFileSync(path.join(REPO_ROOT, from), path.join(bundle, to));
      chmodSync(path.join(bundle, to), mode);
    };
    for (const file of readdirSync(path.join(REPO_ROOT, 'enclave/fleet')).filter(file => /^fleet_.*\.sh$/.test(file))) {
      copy(`enclave/fleet/${file}`, file, 0o755);
    }
    copy('enclave/fleet/fleet_attestation.mjs', 'fleet_attestation.mjs', 0o644);
    for (const [source, filter] of [
      ['enclave/systemd', (name: string) => name.endsWith('.service')],
      ['enclave/fleet/systemd', () => true],
    ] as const) {
      for (const file of readdirSync(path.join(REPO_ROOT, source)).filter(filter)) {
        copy(`${source}/${file}`, `systemd/${file}`, 0o644);
      }
    }
    const bytes = execFileSync('tar', [
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-czf',
      '-',
      '-C',
      bundle,
      '.',
    ]);
    return createHash('sha256').update(bytes).digest('hex');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function addArtifactResources(
  resources: Resources,
  context: DesiredContext,
  labels: Map<string, ResolvedLabel>,
) {
  const bootstrap = await readBootstrap(context);
  const need = (key: string) => {
    if (!bootstrap[key]) {
      throw new Error(`Bootstrap handle '${key}' is missing.`);
    }
    return bootstrap[key];
  };
  const bootstrapId = resources.add({
    declaration: {
      id: 'external/aws-bootstrap',
      kind: 'external',
      operation: 'read',
      dependencies: [],
      inputs: { ...context.spec.aws },
    },
    observe: async () => ({
      state: await readBootstrap(context),
      complete: true,
      delta: { accountId: context.spec.aws.accountId, region: context.spec.aws.region },
    }),
  });
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    AWS_REGION: context.spec.aws.region,
    AWS_DEFAULT_REGION: context.spec.aws.region,
    AWS_PAGER: '',
  };
  for (const key of ['ENCLAVE_ARTIFACT', 'PROXY_IMAGE', 'ROUTER_IMAGE', 'REGISTRAR_IMAGE', 'ARTIFACT_IMAGE', 'FORCE']) {
    delete environment[key];
  }
  const childEnvironment = async () => {
    const credentials = await context.credentials();
    return {
      ...environment,
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: credentials.sessionToken ?? '',
    };
  };
  const s3 = new S3Client({ region: context.spec.aws.region, credentials: context.credentials });
  const bucket = need('fleet/eif-bucket');
  const get = async (key: string) => {
    try {
      return await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    } catch (error) {
      if (error instanceof Error && error.name === 'NoSuchKey') {
        return undefined;
      }
      throw error;
    }
  };
  const hashObject = async (key: string) => {
    const object = await get(key);
    if (!object?.Body) {
      return undefined;
    }
    const hash = createHash('sha256');
    for await (const bytes of object.Body as AsyncIterable<Uint8Array>) {
      hash.update(bytes);
    }
    return hash.digest('hex');
  };
  const uri = (kind: Exclude<ArtifactKind, 'enclave' | 'bundle'>) =>
    need(
      `ecr/oxide-${{ proxy: 'tee-proxy', router: 'tee-router', registrar: 'tee-registrar', relayer: 'relayer', resolver: 'resolver-service', account: 'account-service' }[kind]}-uri`,
    );
  const stage = async (kind: ArtifactKind, hash: string, values: Record<string, string>, imageUri?: string) => {
    const child = exec('bash', [path.join(REPO_ROOT, 'deploy/fleet-stage.sh')], {
      env: {
        ...artifactBuildEnvironment(context.awsProfile, environment),
        VERSION: 'desired',
        PORTAL_ADDRESS: '0x0',
        L2_TOKEN_ADDRESS: '0x0',
        L1_CHAIN_ID: context.spec.l1.chainId,
        ROLLUP_VERSION: '0',
        PROXY_URI: uri('proxy'),
        ROUTER_URI: uri('router'),
        REGISTRAR_URI: uri('registrar'),
        EIF_BUCKET: bucket,
        ...values,
        ARTIFACT_KIND: kind,
        EXPECTED_INPUT_HASH: hash,
        ...(imageUri ? { ARTIFACT_URI: imageUri } : {}),
      },
      maxBuffer: 16 * 1024 * 1024,
    });
    child.child.stderr?.pipe(process.stderr);
    await child;
  };
  const image = (kind: Exclude<ArtifactKind, 'enclave' | 'bundle'>, desired: z.infer<typeof ImageSchema>) => {
    const ecrRepositoryUri = uri(kind);
    const repositoryUri =
      desired.kind === 'pinned' ? pinnedRepository(kind, desired.uri, ecrRepositoryUri) : ecrRepositoryUri;
    const hash = desired.kind === 'source' ? sourceHash(kind) : desired.uri.split('@sha256:')[1];
    const tag = desired.kind === 'source' ? `imageTag=inputs-${hash}` : `imageDigest=sha256:${hash}`;
    const read = async (): Promise<string | null> => {
      if (repositoryUri === PUBLIC_RELAYER_REPOSITORY) {
        return (await publicRelayerImageExists(`sha256:${hash}`)) ? `${repositoryUri}@sha256:${hash}` : null;
      }
      try {
        if (desired.kind === 'source') {
          const repository = JSON.parse(
            (
              await exec(
                'aws',
                [
                  'ecr',
                  'describe-repositories',
                  '--registry-id',
                  context.spec.aws.accountId,
                  '--repository-names',
                  repositoryUri.slice(repositoryUri.indexOf('/') + 1),
                  '--output',
                  'json',
                ],
                { env: await childEnvironment() },
              )
            ).stdout,
          ).repositories?.[0];
          if (repository?.imageTagMutability !== 'IMMUTABLE') {
            throw new Error(`Source image repository ${repositoryUri} must use immutable tags without exclusions.`);
          }
        }
        const result = await exec(
          'aws',
          [
            'ecr',
            'describe-images',
            '--registry-id',
            context.spec.aws.accountId,
            '--repository-name',
            repositoryUri.slice(repositoryUri.indexOf('/') + 1),
            '--image-ids',
            tag,
            '--output',
            'json',
          ],
          { env: await childEnvironment() },
        );
        const value = JSON.parse(result.stdout).imageDetails?.[0]?.imageDigest;
        if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
          throw new Error(`Invalid ${kind} image digest.`);
        }
        return `${repositoryUri}@${value}`;
      } catch (error) {
        if (
          error !== null &&
          typeof error === 'object' &&
          'stderr' in error &&
          String(error.stderr).includes('(ImageNotFoundException)')
        ) {
          return null;
        }
        throw error;
      }
    };
    const id = resources.add({
      declaration: {
        id: `artifacts/${kind}/${hash}`,
        kind: 'artifact',
        operation: desired.kind === 'pinned' ? 'read' : 'converge',
        dependencies: [bootstrapId],
        inputs: {
          kind,
          hash,
          repositoryUri,
          accountId: context.spec.aws.accountId,
          region: context.spec.aws.region,
          source: desired.kind,
        },
      },
      observe: async () => {
        const image = await read();
        return { state: image, complete: image !== null, delta: { repositoryUri, inputHash: hash, image } };
      },
      ...(desired.kind === 'source' ? { apply: () => stage(kind, hash, {}, repositoryUri) } : {}),
    });
    return { id, read };
  };
  const shared = {
    resolver: image('resolver', context.spec.services.resolverImage),
    account: image('account', context.spec.services.accountImage),
  };
  const versions = new Map<
    string,
    {
      ids: string[];
      relayer?: ReturnType<typeof image>;
      read: () => Promise<{
        enclave: EnclaveArtifact | null;
        bundleS3Key: string | null;
        images: Record<string, string | null>;
      }>;
    }
  >();
  const bootHash = sourceHash('bundle');
  const bootKey = `artifacts/boot/${bootHash}/boot-bundle.tar.gz`;
  const expectedBootDigest = bundleDigest();
  const readBoot = async () => {
    const actual = await hashObject(bootKey);
    if (actual !== undefined && actual !== expectedBootDigest) {
      throw new Error('The stored boot bundle differs from the source inputs.');
    }
    return actual ? bootKey : null;
  };
  const bootId = resources.add({
    declaration: {
      id: `artifacts/bundle/${bootHash}`,
      kind: 'artifact',
      operation: 'converge',
      dependencies: [bootstrapId],
      inputs: { bucket, key: bootKey, digest: expectedBootDigest, hash: bootHash },
    },
    observe: async () => {
      const key = await readBoot();
      return { state: key, complete: key !== null, delta: { bucket, key: bootKey, sha256: expectedBootDigest } };
    },
    apply: () => stage('bundle', bootHash, {}),
  });
  for (const [version, label] of labels) {
    const values = {
      PORTAL_ADDRESS: label.l2.inputs.portal,
      L2_TOKEN_ADDRESS: label.l2.token.instance.address,
      L1_CHAIN_ID: label.inputs.chainId,
      ROLLUP_VERSION: label.config.rollupVersion,
    };
    const hash = sourceHash('enclave', values);
    const key = `artifacts/enclave-inputs/${hash}/artifact.json`;
    const read = async () => {
      const object = await get(key);
      if (!object?.Body) {
        return null;
      }
      const artifact = EnclaveArtifact.parse(JSON.parse(await object.Body.transformToString()));
      if (
        artifact.inputHash !== hash ||
        artifact.eifS3Key !== `artifacts/enclave/${artifact.eifSha256}/oxide-tee.eif` ||
        artifact.measurementsS3Key !== `artifacts/enclave/${artifact.eifSha256}/measurements.json`
      ) {
        throw new Error('The enclave cache entry differs from its input key.');
      }
      const measurements = await get(artifact.measurementsS3Key);
      if (
        !measurements?.Body ||
        JSON.parse(await measurements.Body.transformToString()).Measurements?.PCR0 !== artifact.pcr0 ||
        (await hashObject(artifact.eifS3Key)) !== artifact.eifSha256
      ) {
        throw new Error('The stored enclave bytes or measurements differ from the cache entry.');
      }
      return artifact;
    };
    const id = resources.add({
      declaration: {
        id: `artifacts/enclave/${hash}`,
        kind: 'artifact',
        operation: 'converge',
        dependencies: [bootstrapId],
        inputs: { bucket, key, hash, ...values },
      },
      observe: async () => {
        const artifact = await read();
        return {
          state: artifact,
          complete: artifact !== null,
          delta: { inputHash: hash, portal: values.PORTAL_ADDRESS, artifact },
        };
      },
      apply: () => stage('enclave', hash, values),
    });
    const images = {
      proxy: image('proxy', label.config.fleet.proxy),
      router: image('router', label.config.fleet.router),
      registrar: image('registrar', label.config.fleet.registrar),
      ...(label.config.relayer ? { relayer: image('relayer', label.config.relayer.image) } : {}),
    };
    versions.set(version, {
      ids: [id, bootId, ...Object.values(images).map(i => i.id)],
      relayer: images.relayer,
      read: async () => ({
        enclave: await read(),
        bundleS3Key: await readBoot(),
        images: Object.fromEntries(
          await Promise.all(Object.entries(images).map(async ([kind, ref]) => [kind, await ref.read()])),
        ),
      }),
    });
  }
  return { bootstrap, bootstrapId, shared, versions, close: () => s3.destroy() };
}
