import type { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';

import { readNodeUrl } from './node_url.js';

function ssm(values: Record<string, string>): Pick<SSMClient, 'send'> {
  return {
    send: ((command: GetParameterCommand) => {
      const name = command.input.Name!;
      if (!(name in values)) {
        return Promise.reject(Object.assign(new Error(name), { name: 'ParameterNotFound' }));
      }
      return Promise.resolve({ Parameter: { Value: values[name] } });
    }) as SSMClient['send'],
  };
}

describe('readNodeUrl', () => {
  it('reads the URL of the rollup', async () => {
    const values = { '/p/l2/2/L2_AZTEC_NODE_URL': 'https://l2', '/p/AZTEC_NODE_URL': 'https://shared' };
    await expect(readNodeUrl(ssm(values), '/p', '2')).resolves.toBe('https://l2');
  });

  it('falls back to the shared URL when the rollup has no parameter', async () => {
    await expect(readNodeUrl(ssm({ '/p/AZTEC_NODE_URL': 'https://shared' }), '/p', '2')).resolves.toBe(
      'https://shared',
    );
  });

  it('fails when neither parameter exists', async () => {
    await expect(readNodeUrl(ssm({}), '/p', '2')).rejects.toThrow('have no value');
  });

  it('does not hide other SSM errors', async () => {
    const failing = { send: (() => Promise.reject(new Error('AccessDenied'))) as SSMClient['send'] };
    await expect(readNodeUrl(failing, '/p', '2')).rejects.toThrow('AccessDenied');
  });
});
