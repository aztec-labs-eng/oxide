import { describe, expect, it } from '@jest/globals';

import { type ObserverNode, connectManifestNodes } from './aztec_node.js';
import type { DeploymentManifest } from './deployment_manifest.js';
import { entry, manifestOf } from './test_helpers.js';

const PREFIX = '/oxide/dev/versions';
const NODE_A = 'https://node-a.example';
const NODE_B = 'https://node-b.example';
const KEY_SECRET = 'oxide/dev/aztec-node-api-key';

describe('connectManifestNodes', () => {
  it('connects each label through its runtime document, with the key only where the document names one, and skips a label without one', async () => {
    const ssm = fakeSsm({
      [`${PREFIX}/v1/desired-runtime`]: runtimeDocument('v1', NODE_A, { keyed: true }),
      [`${PREFIX}/v2/desired-runtime`]: runtimeDocument('v2', NODE_B, { keyed: false }),
    });
    const secrets = fakeSecrets({ [`${KEY_SECRET}@7`]: 'key-7' });
    const created: { url: string; apiKey?: string }[] = [];
    const create = (endpoint: { url: string; apiKey?: string }) => {
      created.push(endpoint);
      return fakeNode(3);
    };

    const { value, failures } = await connectManifestNodes(manifestOfLabels(['v1', 'v2', 'v9']), {
      ssm,
      secrets,
      versionsParameterPrefix: PREFIX,
      create,
    });

    expect(failures).toEqual([]);
    expect([...value.keys()]).toEqual(['v1', 'v2']);
    expect(created).toEqual([{ url: NODE_A, apiKey: 'key-7' }, { url: NODE_B }]);
    expect(secrets.reads).toEqual([{ SecretId: KEY_SECRET, VersionId: '7' }]);
  });

  it('reads the runtime document of a label once when the label has a portal per token', async () => {
    const ssm = fakeSsm({ [`${PREFIX}/v1/desired-runtime`]: runtimeDocument('v1', NODE_A, { keyed: false }) });
    const reads: string[] = [];
    const counting = {
      send: (command: { input: { Name?: string } }) => {
        reads.push(command.input.Name ?? '');
        return ssm.send(command);
      },
    };

    const { value, failures } = await connectManifestNodes(
      manifestOf([
        entry({ label: 'v1', portal: `0x${'1'.padStart(40, '0')}` }),
        entry({ label: 'v1', portal: `0x${'2'.padStart(40, '0')}` }),
      ]),
      { ssm: counting, secrets: fakeSecrets({}), versionsParameterPrefix: PREFIX, create: () => fakeNode(3) },
    );

    expect(failures).toEqual([]);
    expect([...value.keys()]).toEqual(['v1']);
    expect(reads).toEqual([`${PREFIX}/v1/desired-runtime`]);
  });

  it('fails only the label whose node info call rejects, even when an earlier node answers later', async () => {
    const ssm = fakeSsm({
      [`${PREFIX}/v1/desired-runtime`]: runtimeDocument('v1', NODE_A, { keyed: false }),
      [`${PREFIX}/v2/desired-runtime`]: runtimeDocument('v2', NODE_B, { keyed: false }),
    });
    const slow = { getNodeInfo: () => new Promise(resolve => setTimeout(() => resolve({ rollupVersion: 3 }), 20)) };
    const broken = { getNodeInfo: () => Promise.reject(new Error('node unreachable')) };
    const create = (endpoint: { url: string }) => (endpoint.url === NODE_A ? slow : broken) as unknown as ObserverNode;

    const { value, failures } = await connectManifestNodes(manifestOfLabels(['v1', 'v2']), {
      ssm,
      secrets: fakeSecrets({}),
      versionsParameterPrefix: PREFIX,
      create,
    });

    expect([...value.keys()]).toEqual(['v1']);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([['v2', 'node unreachable']]);
  });

  it('fails only the label whose node serves another rollup', async () => {
    const ssm = fakeSsm({
      [`${PREFIX}/v1/desired-runtime`]: runtimeDocument('v1', NODE_A, { keyed: false }),
      [`${PREFIX}/v2/desired-runtime`]: runtimeDocument('v2', NODE_B, { keyed: false }),
    });
    const create = (endpoint: { url: string }) => fakeNode(endpoint.url === NODE_A ? 3 : 4);

    const { value, failures } = await connectManifestNodes(manifestOfLabels(['v1', 'v2']), {
      ssm,
      secrets: fakeSecrets({}),
      versionsParameterPrefix: PREFIX,
      create,
    });

    expect([...value.keys()]).toEqual(['v1']);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([
      ['v2', 'node serves rollup 4; the entry is bound to rollup 3'],
    ]);
  });
});

function fakeNode(rollupVersion: number): ObserverNode {
  return { getNodeInfo: () => Promise.resolve({ rollupVersion }) } as unknown as ObserverNode;
}

function runtimeDocument(label: string, url: string, options: { keyed: boolean }): string {
  return JSON.stringify({
    schema: 1,
    environment: 'dev',
    version: label,
    values: {
      [`${PREFIX}/${label}/aztec-node-url`]: url,
      ...(options.keyed ? {} : { [KEY_SECRET]: '' }),
    },
    secrets: options.keyed ? { [KEY_SECRET]: { service: 'secrets-manager', name: KEY_SECRET, version: '7' } } : {},
  });
}

function fakeSsm(parameters: Record<string, string>) {
  return {
    send: (command: { input: { Name?: string } }) => {
      const name = command.input.Name ?? '';
      if (!(name in parameters)) {
        return Promise.reject(Object.assign(new Error(`${name} not found`), { name: 'ParameterNotFound' }));
      }
      return Promise.resolve({ Parameter: { Value: parameters[name] } });
    },
  };
}

function fakeSecrets(values: Record<string, string>) {
  const reads: { SecretId?: string; VersionId?: string }[] = [];
  return {
    reads,
    send: (command: { input: { SecretId?: string; VersionId?: string } }) => {
      const { SecretId, VersionId } = command.input;
      reads.push({ SecretId, VersionId });
      return Promise.resolve({ SecretString: values[`${SecretId}@${VersionId}`] });
    },
  };
}

function manifestOfLabels(labels: string[]): DeploymentManifest {
  return manifestOf(
    labels.map((label, index) => entry({ label, portal: `0x${(index + 1).toString(16).padStart(40, '0')}` })),
  );
}
