import { NoSuchKey } from '@aws-sdk/client-s3';
import { describe, expect, it } from '@jest/globals';

import { deployment } from './deployment_env_manifest_v4.fixtures.js';
import {
  type DeploymentEnvManifestV4,
  type PublishClients,
  publishDeploymentEnvManifestV4,
  upsertDeployment,
} from './deployment_env_manifest_v4.js';

const NOW = '2026-09-04T00:00:00.000Z';

function fakeClients(stored: string | undefined): PublishClients & { sent: string[]; bodies: string[] } {
  const sent: string[] = [];
  const bodies: string[] = [];
  const s3 = {
    send: (command: { constructor: { name: string }; input?: { Body?: string } }) => {
      sent.push(command.constructor.name);
      if (command.constructor.name === 'GetObjectCommand') {
        if (stored === undefined) {
          return Promise.reject(new NoSuchKey({ message: 'no such key', $metadata: {} }));
        }
        return Promise.resolve({ Body: { transformToString: () => Promise.resolve(stored) } });
      }
      bodies.push(command.input?.Body ?? '');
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
    bodies,
  };
}

const target = { bucket: 'b', distributionId: 'd', key: 'staging.v4.json' };
const v1 = deployment('v1', 0x1000);
const stored: DeploymentEnvManifestV4 = { schemaVersion: '4', deployments: [v1] };
const upsertV2 = (doc: DeploymentEnvManifestV4) => upsertDeployment(doc, deployment('v2', 0x2000), NOW);

describe('publishDeploymentEnvManifestV4', () => {
  it('--plan reads, reports the diff and writes nothing', async () => {
    const clients = fakeClients(JSON.stringify(stored));
    const { changes } = await publishDeploymentEnvManifestV4({ ...target, plan: true, clients, mutate: upsertV2 });
    expect(changes).toEqual([`added v2 ${deployment('v2', 0x2000).portal}`]);
    expect(clients.sent).toEqual(['GetObjectCommand']);
  });

  it('seeds an empty document when the object is absent, then puts and invalidates', async () => {
    const clients = fakeClients(undefined);
    const { after } = await publishDeploymentEnvManifestV4({ ...target, clients, mutate: upsertV2 });
    expect(after.deployments.map(d => d.label)).toEqual(['v2']);
    expect(clients.sent).toEqual(['GetObjectCommand', 'PutObjectCommand', 'CreateInvalidationCommand']);
    expect(JSON.parse(clients.bodies[0])).toEqual(after);
  });

  it('refuses to overwrite an object that is not a v4 document', async () => {
    for (const body of [JSON.stringify({ schemaVersion: '3', versions: {} }), 'null']) {
      const clients = fakeClients(body);
      await expect(publishDeploymentEnvManifestV4({ ...target, clients, mutate: upsertV2 })).rejects.toThrow(
        /not "4"; refusing to overwrite/,
      );
      expect(clients.sent).toEqual(['GetObjectCommand']);
    }
  });

  it('writes nothing when the mutation changes no byte', async () => {
    const clients = fakeClients(JSON.stringify(stored, null, 2) + '\n');
    await publishDeploymentEnvManifestV4({ ...target, clients, mutate: doc => doc });
    expect(clients.sent).toEqual(['GetObjectCommand']);
  });
});
