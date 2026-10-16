import { describe, expect, it } from '@jest/globals';

import { type ObserverNode, connectManifestNodes } from './aztec_node.js';
import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { MANIFEST_URL, deploymentOf, entry, manifestOf, releasesDocument } from './test_helpers.js';

const PREFIX = '/oxide/dev/deploy';
const NODE_A = 'https://node-a.example';
const NODE_B = 'https://node-b.example';
const KEY_SECRET = 'oxide/dev/shared/aztec-node-api-key';

describe('connectManifestNodes', () => {
  it('connects each label through the node URL of its rollup, else the environment node URL, with the API key', async () => {
    const ssm = fakeSsm({
      [`${PREFIX}/l2/3/L2_AZTEC_NODE_URL`]: NODE_A,
      [`${PREFIX}/AZTEC_NODE_URL`]: NODE_B,
    });
    const secrets = fakeSecrets({ [KEY_SECRET]: 'key-7' });
    const created: { url: string; apiKey?: string }[] = [];
    const create = (endpoint: { url: string; apiKey?: string }) => {
      created.push(endpoint);
      return fakeNode(endpoint.url === NODE_A ? 3 : 4);
    };

    const { value, failures } = await connectManifestNodes(
      manifestOfLabels([
        ['v1', '3'],
        ['v2', '4'],
        ['v3', '3'],
      ]),
      { ssm, secrets, deployParameterPrefix: PREFIX, apiKeySecretId: KEY_SECRET, create },
    );

    expect(failures).toEqual([]);
    expect([...value.keys()]).toEqual(['v1', 'v2', 'v3']);
    expect(created).toEqual([
      { url: NODE_A, apiKey: 'key-7' },
      { url: NODE_B, apiKey: 'key-7' },
    ]);
    expect(ssm.reads).toEqual([
      `${PREFIX}/l2/3/L2_AZTEC_NODE_URL`,
      `${PREFIX}/l2/4/L2_AZTEC_NODE_URL`,
      `${PREFIX}/AZTEC_NODE_URL`,
    ]);
    expect(secrets.reads).toEqual([KEY_SECRET]);
  });

  it('connects without a key when the API key secret is empty, and skips a label with no node URL', async () => {
    const ssm = fakeSsm({ [`${PREFIX}/l2/3/L2_AZTEC_NODE_URL`]: NODE_A });
    const created: { url: string; apiKey?: string }[] = [];
    const create = (endpoint: { url: string; apiKey?: string }) => {
      created.push(endpoint);
      return fakeNode(3);
    };

    const { value, failures } = await connectManifestNodes(
      manifestOfLabels([
        ['v1', '3'],
        ['v2', '4'],
      ]),
      {
        ssm,
        secrets: fakeSecrets({ [KEY_SECRET]: ' ' }),
        deployParameterPrefix: PREFIX,
        apiKeySecretId: KEY_SECRET,
        create,
      },
    );

    expect(failures).toEqual([]);
    expect([...value.keys()]).toEqual(['v1']);
    expect(created).toEqual([{ url: NODE_A }]);
  });

  it('fails every connected label when the API key secret cannot be read', async () => {
    const ssm = fakeSsm({ [`${PREFIX}/AZTEC_NODE_URL`]: NODE_A });

    const { value, failures } = await connectManifestNodes(
      manifestOfLabels([
        ['v1', '3'],
        ['v2', '3'],
      ]),
      {
        ssm,
        secrets: fakeSecrets({}),
        deployParameterPrefix: PREFIX,
        apiKeySecretId: KEY_SECRET,
        create: () => fakeNode(3),
      },
    );

    expect([...value.keys()]).toEqual([]);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([
      ['v1', `${KEY_SECRET} not found`],
      ['v2', `${KEY_SECRET} not found`],
    ]);
  });

  it('fails only the labels of a rollup whose node URL is not an HTTP(S) URL', async () => {
    const ssm = fakeSsm({ [`${PREFIX}/l2/3/L2_AZTEC_NODE_URL`]: 'node-a', [`${PREFIX}/AZTEC_NODE_URL`]: NODE_B });

    const { value, failures } = await connectManifestNodes(
      manifestOfLabels([
        ['v1', '3'],
        ['v2', '4'],
      ]),
      {
        ssm,
        secrets: fakeSecrets({ [KEY_SECRET]: '' }),
        deployParameterPrefix: PREFIX,
        apiKeySecretId: KEY_SECRET,
        create: () => fakeNode(4),
      },
    );

    expect([...value.keys()]).toEqual(['v2']);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([
      ['v1', `${PREFIX}/l2/3/L2_AZTEC_NODE_URL is not an HTTP(S) URL`],
    ]);
  });

  it('connects and fails a label with two bridges once', async () => {
    const ssm = fakeSsm({
      [`${PREFIX}/l2/3/L2_AZTEC_NODE_URL`]: 'node-a',
      [`${PREFIX}/l2/4/L2_AZTEC_NODE_URL`]: NODE_B,
    });
    const twoBridges = (label: string, rollupVersion: string, portals: string[]) =>
      deploymentOf(...portals.map(portal => entry({ label, rollupVersion, portal })));
    const manifest = parseManifest(
      MANIFEST_URL,
      releasesDocument([
        twoBridges('v1', '3', [
          '0x0000000000000000000000000000000000000a01',
          '0x0000000000000000000000000000000000000a02',
        ]),
        twoBridges('v2', '4', [
          '0x0000000000000000000000000000000000000b01',
          '0x0000000000000000000000000000000000000b02',
        ]),
      ]),
    );

    const { value, failures } = await connectManifestNodes(manifest, {
      ssm,
      secrets: fakeSecrets({ [KEY_SECRET]: '' }),
      deployParameterPrefix: PREFIX,
      apiKeySecretId: KEY_SECRET,
      create: () => fakeNode(4),
    });

    expect(manifest.deployments).toHaveLength(4);
    expect([...value.keys()]).toEqual(['v2']);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([
      ['v1', `${PREFIX}/l2/3/L2_AZTEC_NODE_URL is not an HTTP(S) URL`],
    ]);
  });

  it('fails only the label whose node info call rejects, even when an earlier node answers later', async () => {
    const ssm = fakeSsm({ [`${PREFIX}/l2/3/L2_AZTEC_NODE_URL`]: NODE_A, [`${PREFIX}/l2/4/L2_AZTEC_NODE_URL`]: NODE_B });
    const slow = { getNodeInfo: () => new Promise(resolve => setTimeout(() => resolve({ rollupVersion: 3 }), 20)) };
    const broken = { getNodeInfo: () => Promise.reject(new Error('node unreachable')) };
    const create = (endpoint: { url: string }) => (endpoint.url === NODE_A ? slow : broken) as unknown as ObserverNode;

    const { value, failures } = await connectManifestNodes(
      manifestOfLabels([
        ['v1', '3'],
        ['v2', '4'],
      ]),
      {
        ssm,
        secrets: fakeSecrets({ [KEY_SECRET]: '' }),
        deployParameterPrefix: PREFIX,
        apiKeySecretId: KEY_SECRET,
        create,
      },
    );

    expect([...value.keys()]).toEqual(['v1']);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([['v2', 'node unreachable']]);
  });

  it('fails only the label whose node serves another rollup', async () => {
    const ssm = fakeSsm({ [`${PREFIX}/l2/3/L2_AZTEC_NODE_URL`]: NODE_A, [`${PREFIX}/l2/4/L2_AZTEC_NODE_URL`]: NODE_B });
    const create = (endpoint: { url: string }) => fakeNode(endpoint.url === NODE_A ? 3 : 5);

    const { value, failures } = await connectManifestNodes(
      manifestOfLabels([
        ['v1', '3'],
        ['v2', '4'],
      ]),
      {
        ssm,
        secrets: fakeSecrets({ [KEY_SECRET]: '' }),
        deployParameterPrefix: PREFIX,
        apiKeySecretId: KEY_SECRET,
        create,
      },
    );

    expect([...value.keys()]).toEqual(['v1']);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([
      ['v2', 'node serves rollup 5; the entry is bound to rollup 4'],
    ]);
  });
});

function fakeNode(rollupVersion: number): ObserverNode {
  return { getNodeInfo: () => Promise.resolve({ rollupVersion }) } as unknown as ObserverNode;
}

function fakeSsm(parameters: Record<string, string>) {
  const reads: string[] = [];
  return {
    reads,
    send: (command: { input: { Name?: string } }) => {
      const name = command.input.Name ?? '';
      reads.push(name);
      if (!(name in parameters)) {
        return Promise.reject(Object.assign(new Error(`${name} not found`), { name: 'ParameterNotFound' }));
      }
      return Promise.resolve({ Parameter: { Value: parameters[name] } });
    },
  };
}

function fakeSecrets(values: Record<string, string>) {
  const reads: string[] = [];
  return {
    reads,
    send: (command: { input: { SecretId?: string } }) => {
      const id = command.input.SecretId ?? '';
      reads.push(id);
      if (!(id in values)) {
        return Promise.reject(Object.assign(new Error(`${id} not found`), { name: 'ResourceNotFoundException' }));
      }
      return Promise.resolve({ SecretString: values[id] });
    },
  };
}

function manifestOfLabels(labels: [string, string][]): DeploymentManifest {
  return manifestOf(
    labels.map(([label, rollupVersion], index) =>
      entry({ label, rollupVersion, portal: `0x${(index + 1).toString(16).padStart(40, '0')}` }),
    ),
  );
}
