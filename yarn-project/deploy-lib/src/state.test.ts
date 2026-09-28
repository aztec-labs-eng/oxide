import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';

import { VersionState, isParameterNotFound, isSecretNotFound } from './state.js';

/**
 * In-memory SSM stand-in. Inspects each command by class and input, so the same code path the real
 * client drives (GetParameter/PutParameter/DeleteParameter) is exercised. Records every put so tests
 * can assert on Type (String vs SecureString) and Overwrite.
 */
class FakeSsm {
  readonly store = new Map<string, { value: string; type: string }>();
  readonly puts: Array<{ name: string; value: string; type: string; overwrite: boolean | undefined }> = [];

  send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof GetParameterCommand) {
      const name = cmd.input.Name!;
      const entry = this.store.get(name);
      if (!entry) {
        return Promise.reject(named('ParameterNotFound', `no such parameter ${name}`));
      }
      return Promise.resolve({ Parameter: { Value: entry.value } });
    }
    if (cmd instanceof PutParameterCommand) {
      const name = cmd.input.Name!;
      if (cmd.input.Overwrite === false && this.store.has(name)) {
        return Promise.reject(named('ParameterAlreadyExists', `${name} already exists`));
      }
      this.store.set(name, { value: cmd.input.Value!, type: cmd.input.Type ?? 'String' });
      this.puts.push({
        name,
        value: cmd.input.Value!,
        type: cmd.input.Type ?? 'String',
        overwrite: cmd.input.Overwrite,
      });
      return Promise.resolve({});
    }
    if (cmd instanceof DeleteParameterCommand) {
      const name = cmd.input.Name!;
      if (!this.store.delete(name)) {
        return Promise.reject(named('ParameterNotFound', `no such parameter ${name}`));
      }
      return Promise.resolve({});
    }
    return Promise.reject(new Error(`unexpected command ${(cmd as object).constructor.name}`));
  }

  seed(name: string, value: string): void {
    this.store.set(name, { value, type: 'String' });
  }
}

/**
 * In-memory Secrets Manager stand-in. A missing secret rejects with `ResourceNotFoundException`,
 * matching the real SDK (which throws rather than resolving an empty `SecretString`).
 */
class FakeSecrets {
  readonly store = new Map<string, string>();
  send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof GetSecretValueCommand) {
      const id = cmd.input.SecretId!;
      if (!this.store.has(id)) {
        return Promise.reject(named('ResourceNotFoundException', `no such secret ${id}`));
      }
      return Promise.resolve({ SecretString: this.store.get(id) });
    }
    return Promise.reject(new Error('unexpected secrets command'));
  }
  seed(id: string, value: string): void {
    this.store.set(id, value);
  }
}

function named(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

function newState(version = 'v9'): { st: VersionState; ssm: FakeSsm; secrets: FakeSecrets } {
  const ssm = new FakeSsm();
  const secrets = new FakeSecrets();
  const st = new VersionState(version, ssm as unknown as SSMClient, secrets as unknown as SecretsManagerClient, 'dev');
  return { st, ssm, secrets };
}

describe('VersionState param naming', () => {
  const { st } = newState('v9');
  it('builds version/l1/shared parameter paths', () => {
    expect(st.versionParam('portal')).toBe('/oxide/dev/versions/v9/portal');
    expect(st.l1Param('chain-id')).toBe('/oxide/dev/l1/chain-id');
    expect(st.sharedParam('deploy-role-arn')).toBe('/oxide/dev/shared/deploy-role-arn');
    expect(st.l2AccountParam('operator')).toBe('/oxide/dev/versions/v9/l2-operator-account');
    expect(st.l2AccountSecretParam('operator')).toBe('/oxide/dev/versions/v9/l2-operator-account-secret');
    expect(st.l2AccountParam('resolver')).toBe('/oxide/dev/versions/v9/l2-resolver-account');
    expect(st.l2AccountSecretParam('resolver')).toBe('/oxide/dev/versions/v9/l2-resolver-account-secret');
  });
});

describe('VersionState L2 accounts', () => {
  it('rejects a secret blob missing the salt field', async () => {
    const { st, ssm } = newState();
    ssm.seed(st.l2AccountSecretParam('operator'), JSON.stringify({ secret: '0xsec' }));
    await expect(st.getL2AccountSecret('operator')).rejects.toThrow(/missing secret\/salt/);
  });
});

describe('VersionState shared L1 token', () => {
  it('reads the canonical token-address', async () => {
    const { st, ssm } = newState();
    ssm.seed(st.l1Param('token-address'), '0xdai');
    expect(await st.token()).toBe('0xdai');
  });

  it('falls back to the legacy test-token-address', async () => {
    const { st, ssm } = newState();
    ssm.seed(st.l1Param('test-token-address'), '0xtst');
    expect(await st.token()).toBe('0xtst');
  });

  it('prefers the canonical key when both are set', async () => {
    const { st, ssm } = newState();
    ssm.seed(st.l1Param('token-address'), '0xdai');
    ssm.seed(st.l1Param('test-token-address'), '0xtst');
    expect(await st.token()).toBe('0xdai');
  });

  it('points at the shared L1 deploy when the token is missing', async () => {
    const { st } = newState();
    await expect(st.token()).rejects.toThrow(/shared-l1\.sh/);
  });
});

describe('VersionState fee-juice claim store', () => {
  const claim = { claimAmount: '100', claimSecret: '0x' + '1'.repeat(64), messageHash: '0xmsg', messageLeafIndex: '7' };

  it('round-trips as a SecureString and clears', async () => {
    const { st, ssm } = newState();
    const store = st.claimStore('operator');
    expect(await store.get()).toBeUndefined();
    await store.set(claim);
    expect(ssm.puts.find(p => p.name.endsWith('/fee-juice-pending-claim'))).toMatchObject({ type: 'SecureString' });
    expect(await store.get()).toEqual(claim);
    await store.clear();
    expect(await store.get()).toBeUndefined();
  });

  it("scopes the claim per role so one role never resumes another's bridge", async () => {
    const { st } = newState();
    expect(st.claimStore('operator').location).toBe('/oxide/dev/versions/v9/fee-juice-pending-claim');
    expect(st.claimStore('resolver').location).toBe('/oxide/dev/versions/v9/resolver-fee-juice-pending-claim');
    await st.claimStore('operator').set(claim);
    expect(await st.claimStore('resolver').get()).toBeUndefined();
  });

  it('rejects a stored blob missing claim fields', async () => {
    const { st, ssm } = newState();
    ssm.seed(st.claimStore('operator').location, JSON.stringify({ claimAmount: '100' }));
    await expect(st.claimStore('operator').get()).rejects.toThrow(/missing claim fields/);
  });
});

describe('VersionState required reads', () => {
  it('throws a pointed error on a missing required value', async () => {
    const { st } = newState();
    await expect(st.aztecNodeUrl()).rejects.toThrow(/empty or missing/);
  });

  it('throws a bootstrap pointer on a missing shared handle', async () => {
    const { st } = newState();
    await expect(st.chainId()).rejects.toThrow(/oxide-infra/);
  });
});

describe('VersionState secrets', () => {
  it('reads and validates the L1 RPC URL', async () => {
    const { st, secrets } = newState();
    secrets.seed('oxide/dev/l1-rpc-url', '  https://node.example/key  ');
    expect(await st.l1RpcUrl()).toBe('https://node.example/key');
  });

  it('rejects a non-http L1 RPC URL', async () => {
    const { st, secrets } = newState();
    secrets.seed('oxide/dev/l1-rpc-url', 'ftp://nope');
    await expect(st.l1RpcUrl()).rejects.toThrow(/http/);
  });

  it('reads and validates the deployer key', async () => {
    const { st, secrets } = newState();
    const key = '0x' + 'a'.repeat(64);
    secrets.seed('oxide/dev/portal-deployer-key', key + '\n');
    expect(await st.deployerKey()).toBe(key);
  });

  it('rejects a malformed deployer key', async () => {
    const { st, secrets } = newState();
    secrets.seed('oxide/dev/portal-deployer-key', '0xdeadbeef');
    await expect(st.deployerKey()).rejects.toThrow(/private key/);
  });

  it('returns undefined for an absent Aztec node API key', async () => {
    const { st } = newState();
    expect(await st.aztecNodeApiKey()).toBeUndefined();
  });

  it('reads the Aztec node API key from the deployment-env secret scope', async () => {
    const { st, secrets } = newState();
    secrets.seed('oxide/dev/aztec-node-api-key', ' a-key-value ');
    expect(await st.aztecNodeApiKey()).toBe('a-key-value');
  });

  it('surfaces a pointed error (not a raw SDK throw) for an absent required secret', async () => {
    const { st } = newState();
    await expect(st.l1RpcUrl()).rejects.toThrow(/Seed via/);
  });
});

describe('isParameterNotFound', () => {
  it('matches the SDK ParameterNotFound shape only', () => {
    expect(isParameterNotFound(named('ParameterNotFound', 'x'))).toBe(true);
    expect(isParameterNotFound(named('ThrottlingException', 'x'))).toBe(false);
    expect(isParameterNotFound(null)).toBe(false);
  });
});

describe('isSecretNotFound', () => {
  it('matches the SDK ResourceNotFoundException shape only', () => {
    expect(isSecretNotFound(named('ResourceNotFoundException', 'x'))).toBe(true);
    expect(isSecretNotFound(named('ThrottlingException', 'x'))).toBe(false);
    expect(isSecretNotFound(null)).toBe(false);
  });
});

describe('desired runtime authority', () => {
  it('does not revive an omitted version setting from legacy rows', async () => {
    const { st, ssm } = newState();
    ssm.seed('/oxide/dev/versions/v9/l2-token', 'legacy-token');
    ssm.seed(
      '/oxide/dev/versions/v9/desired-runtime',
      JSON.stringify({
        schema: 1,
        environment: 'dev',
        version: 'v9',
        values: { '/oxide/dev/versions/v9/portal': 'reviewed-portal' },
        secrets: {},
      }),
    );
    expect(await st.getPortal()).toBe('reviewed-portal');
    expect(await st.getL2Token()).toBeUndefined();
    expect(ssm.puts).toHaveLength(0);
  });
});
