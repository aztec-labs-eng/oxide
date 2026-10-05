import { afterEach, expect, jest, test } from '@jest/globals';

import { PUBLIC_RELAYER_REPOSITORY } from './artifacts.js';
import type { DesiredContext } from './context.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';
import { addLabelServices } from './services.js';

const portal = `0x${'ab'.repeat(20)}`;
const imageId = 'artifacts/relayer/abc';

async function fixture(relayerHost: string | undefined) {
  const resources = new Resources();
  const ref = (name: string) => ({ service: 'ssm', name, version: '1' });
  const context = {
    spec: {
      environment: 'staging',
      activeLabel: 'v13',
      manifest: { publicUrl: 'https://manifest.example/staging.v4.json' },
      l1: { rpc: ref('/rpc') },
    },
    signer: () => Promise.resolve({}),
    secret: (secret: { name: string }) => Promise.resolve({ identity: { name: secret.name, version: '1' } }),
  } as unknown as DesiredContext;
  const label = {
    version: 'v12',
    config: {
      aztecNodeUrl: 'https://aztec.example',
      relayer: { signer: { key: ref('/relayer-key') }, modes: ['l1-operations'], allowUnprofitable: true },
    },
    predicted: { addresses: { portal } },
  } as unknown as ResolvedLabel;
  const options = {
    artifacts: {
      bootstrap: {},
      versions: new Map([
        [
          'v12',
          {
            ids: ['artifacts/enclave/x', 'artifacts/bundle/y', imageId],
            relayer: {
              id: imageId,
              read: () => Promise.resolve(`${PUBLIC_RELAYER_REPOSITORY}@sha256:${'0'.repeat(64)}`),
            },
          },
        ],
      ]),
    },
    cloud: {
      id: 'labels/v12/infrastructure',
      read: () => Promise.resolve({ ids: relayerHost ? { 'aws_instance.relayer[0]': relayerHost } : {} }),
    },
    manifestId: 'environment/manifest-delivery',
    fleetId: 'labels/v12/actions/capacity',
  } as unknown as Parameters<typeof addLabelServices>[3];
  const { relayer } = await addLabelServices(resources, context, label, options);
  return resources.byId.get(relayer!)!;
}

afterEach(() => {
  jest.restoreAllMocks();
});

test('the relayer service depends only on its image', async () => {
  const relayer = await fixture('i-relayer');
  expect(relayer.declaration.dependencies).toEqual([imageId]);
});

test('the relayer does not start without its host', async () => {
  const relayer = await fixture(undefined);
  await expect(relayer.apply!()).rejects.toThrow('has no relayer host');
});

test('the relayer does not start before the published manifest lists its portal', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify({ deployments: [{ portal: `0x${'cd'.repeat(20)}` }] })));
  const relayer = await fixture('i-relayer');
  await expect(relayer.apply!()).rejects.toThrow(`does not list portal ${portal}`);
});
