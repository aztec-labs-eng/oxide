import { NoSuchKey } from '@aws-sdk/client-s3';
import { describe, expect, it } from '@jest/globals';

import { deployment } from './deployment_env_manifest.fixtures.js';
import {
  type DeploymentEnvManifest,
  type PublishClients,
  publishDeploymentEnvManifest,
  readStoredManifest,
  upsertDeployment,
} from './deployment_env_manifest.js';

const NOW = '2026-09-04T00:00:00.000Z';

type PutInput = {
  Body?: string;
  IfMatch?: string;
  IfNoneMatch?: string;
  ServerSideEncryption?: string;
  SSEKMSKeyId?: string;
};

function fakeClients(
  stored: string | undefined,
  opts: { etag?: string; putStatus?: number } = { etag: '"stored"' },
): PublishClients & { sent: string[]; puts: PutInput[] } {
  const sent: string[] = [];
  const puts: PutInput[] = [];
  const s3 = {
    send: (command: { constructor: { name: string }; input?: PutInput }) => {
      sent.push(command.constructor.name);
      if (command.constructor.name === 'GetObjectCommand') {
        if (stored === undefined) {
          return Promise.reject(new NoSuchKey({ message: 'no such key', $metadata: {} }));
        }
        return Promise.resolve({ Body: { transformToString: () => Promise.resolve(stored) }, ETag: opts.etag });
      }
      puts.push(command.input ?? {});
      if (opts.putStatus) {
        return Promise.reject(
          Object.assign(new Error('precondition'), { $metadata: { httpStatusCode: opts.putStatus } }),
        );
      }
      return Promise.resolve({});
    },
  };
  const cloudfront = {
    send: (command: { constructor: { name: string } }) => (sent.push(command.constructor.name), Promise.resolve({})),
  };
  return {
    s3: s3 as unknown as PublishClients['s3'],
    cloudfront: cloudfront as unknown as PublishClients['cloudfront'],
    sent,
    puts,
  };
}

const target = { bucket: 'b', distributionId: 'd', kmsKeyArn: 'arn:aws:kms:us-east-1:1:key/k', key: 'staging.v4.json' };
const v1 = deployment('v1', 0x1000);
const stored: DeploymentEnvManifest = { schemaVersion: '4', deployments: [v1] };
const upsertV2 = (doc: DeploymentEnvManifest) => upsertDeployment(doc, deployment('v2', 0x2000), NOW);

describe('publishDeploymentEnvManifest', () => {
  it('--plan reads, reports the diff and writes nothing', async () => {
    const clients = fakeClients(JSON.stringify(stored));
    const { changes } = await publishDeploymentEnvManifest({ ...target, plan: true, clients, mutate: upsertV2 });
    expect(changes).toEqual([`added v2 ${deployment('v2', 0x2000).portal}`]);
    expect(clients.sent).toEqual(['GetObjectCommand']);
  });

  it('seeds an empty document when the object is absent, creates it only if still absent, and invalidates', async () => {
    const clients = fakeClients(undefined);
    const { after } = await publishDeploymentEnvManifest({ ...target, clients, mutate: upsertV2 });
    expect(after.deployments.map(d => d.label)).toEqual(['v2']);
    expect(clients.sent).toEqual(['GetObjectCommand', 'PutObjectCommand', 'CreateInvalidationCommand']);
    expect(JSON.parse(clients.puts[0].Body ?? '')).toEqual(after);
    expect(clients.puts[0].IfNoneMatch).toBe('*');
    expect(clients.puts[0].IfMatch).toBeUndefined();
    expect(clients.puts[0].ServerSideEncryption).toBe('aws:kms');
    expect(clients.puts[0].SSEKMSKeyId).toBe(target.kmsKeyArn);
  });

  it('writes a known object only if its ETag is unchanged, and names the race on a 412', async () => {
    const clients = fakeClients(JSON.stringify(stored), { etag: '"abc"' });
    await publishDeploymentEnvManifest({ ...target, clients, mutate: upsertV2 });
    expect(clients.puts[0].IfMatch).toBe('"abc"');
    const raced = fakeClients(JSON.stringify(stored), { etag: '"abc"', putStatus: 412 });
    await expect(publishDeploymentEnvManifest({ ...target, clients: raced, mutate: upsertV2 })).rejects.toThrow(
      /changed since it was read; re-run/,
    );
    expect(raced.sent).toEqual(['GetObjectCommand', 'PutObjectCommand']);
  });

  it('refuses to write over an object that came back without an ETag', async () => {
    const clients = fakeClients(JSON.stringify(stored), {});
    await expect(publishDeploymentEnvManifest({ ...target, clients, mutate: upsertV2 })).rejects.toThrow(
      /without an ETag/,
    );
    expect(clients.sent).toEqual(['GetObjectCommand']);
  });

  it('refuses to overwrite an object that is not a schema-4 document', async () => {
    for (const body of [JSON.stringify({ schemaVersion: '3', versions: {} }), 'null']) {
      const clients = fakeClients(body);
      await expect(publishDeploymentEnvManifest({ ...target, clients, mutate: upsertV2 })).rejects.toThrow(
        /not "4"; refusing to overwrite/,
      );
      expect(clients.sent).toEqual(['GetObjectCommand']);
    }
  });

  it('writes nothing when the mutation changes no byte', async () => {
    const clients = fakeClients(JSON.stringify(stored, null, 2) + '\n');
    await publishDeploymentEnvManifest({ ...target, clients, mutate: doc => doc });
    expect(clients.sent).toEqual(['GetObjectCommand']);
  });
});

describe('readStoredManifest', () => {
  it('returns the stored document, undefined for an absent object, and refuses another schema', async () => {
    expect(await readStoredManifest(fakeClients(JSON.stringify(stored)).s3, 'b', 'k')).toEqual(stored);
    expect(await readStoredManifest(fakeClients(undefined).s3, 'b', 'k')).toBeUndefined();
    await expect(readStoredManifest(fakeClients('{"schemaVersion":"3"}').s3, 'b', 'k')).rejects.toThrow(
      /schemaVersion "3", not "4"/,
    );
    await expect(
      readStoredManifest(fakeClients('{"schemaVersion":"4","deployments":[{}]}').s3, 'b', 'k'),
    ).rejects.toThrow();
    await expect(readStoredManifest(fakeClients('not json').s3, 'b', 'k')).rejects.toThrow(/JSON/);
    const denied = {
      send: () => Promise.reject(Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' })),
    } as unknown as PublishClients['s3'];
    await expect(readStoredManifest(denied, 'b', 'k')).rejects.toThrow(/AccessDenied/);
  });
});
