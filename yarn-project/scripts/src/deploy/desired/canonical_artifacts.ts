import { loadContractArtifact } from '@aztec/aztec.js/abi';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';

import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

import { checkedFile } from './adopted_label.js';
import type { DesiredContext } from './context.js';
import type { Resources } from './resources.js';

export async function addCanonicalArtifacts(
  resources: Resources,
  context: DesiredContext,
  directory: string,
  profile?: string,
) {
  const config = context.spec.zkMoney;
  if (config?.target !== 'canonical-staging' && config?.target !== 'canonical-production') {
    return [];
  }
  const ids: string[] = [];
  for (const [classId, artifact] of Object.entries(config.artifacts)) {
    if (!artifact.file) {
      continue;
    }
    const key = `artifacts/${artifact.sha256}.json`;
    if (artifact.url !== new URL(`/${key}`, config.profileUrl).href) {
      throw new Error('A local historical artifact requires its canonical content-addressed URL.');
    }
    const bytes = () => checkedFile(directory, artifact.file!, artifact.sha256);
    if (
      (await getContractClassFromArtifact(loadContractArtifact(JSON.parse(bytes().toString())))).id.toString() !==
      classId
    ) {
      throw new Error('Historical artifact class differs from its catalog key.');
    }
    const withClient = async <T>(run: (client: S3Client) => Promise<T>) => {
      const client = new S3Client({ region: config.region, credentials: cliCredentialProvider(profile) });
      try {
        return await run(client);
      } finally {
        client.destroy();
      }
    };
    const location = { Bucket: config.storage.profileBucket, Key: key, ExpectedBucketOwner: config.accountId };
    const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
    ids.push(
      resources.add({
        declaration: {
          id: `frontend/artifacts/${artifact.sha256}`,
          kind: 'artifact',
          phase: 'frontend',
          operation: 'publish',
          dependencies: [],
          inputs: { classId, ...artifact, ...location },
        },
        observe: async () => {
          const stored = await withClient(async client => {
            try {
              const result = await client.send(new GetObjectCommand(location));
              if (!result.Body) {
                throw new Error('Historical artifact response has no body.');
              }
              return sha(await result.Body.transformToByteArray());
            } catch (error) {
              if (error instanceof Error && error.name === 'NoSuchKey') {
                return null;
              }
              throw error;
            }
          });
          if (stored && stored !== artifact.sha256) {
            throw new Error('An immutable historical artifact has different bytes.');
          }
          if (stored) {
            const response = await fetch(artifact.url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
            if (!response.ok || sha(new Uint8Array(await response.arrayBuffer())) !== artifact.sha256) {
              throw new Error('Historical artifact CDN delivery differs.');
            }
          }
          return {
            state: stored,
            complete: stored === artifact.sha256,
            delta: { url: artifact.url, sha256: artifact.sha256 },
          };
        },
        apply: () =>
          withClient(async client => {
            try {
              await client.send(
                new PutObjectCommand({
                  ...location,
                  Body: bytes(),
                  ContentType: 'application/json',
                  CacheControl: 'public,max-age=31536000,immutable',
                  IfNoneMatch: '*',
                }),
              );
            } catch (error) {
              if (!(error instanceof Error && error.name === 'PreconditionFailed')) {
                throw error;
              }
            }
          }),
      }),
    );
  }
  return ids;
}
