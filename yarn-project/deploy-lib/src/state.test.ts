import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  DeleteParameterCommand,
  DeleteParametersCommand,
  GetParameterCommand,
  PutParameterCommand,
  type SSMClient,
} from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';

import { type ResolverLayerConfig, resolverLayerConfigFor } from './resolver_layer_config.js';
import { ResolverState } from './resolver_state.js';
import {
  HOST_OUTPUT_KEYS,
  L1_L2_OUTPUT_KEYS,
  L2_ACCOUNT_KEYS,
  ProtocolVersionState,
  isParameterNotFound,
  isSecretNotFound,
  stagedVersionsFromParameterNames,
} from './state.js';

/**
 * In-memory SSM stand-in. Inspects each command by class and input, so the same code path the real
 * client drives (GetParameter/PutParameter/DeleteParameter) is exercised. Records every put so tests
 * can assert on Type (String vs SecureString) and Overwrite.
 */
class FakeSsm {
  readonly store = new Map<string, { value: string; type: string }>();
  readonly puts: Array<{ name: string; value: string; type: string; overwrite: boolean | undefined }> = [];
  readonly deleteBatches: string[][] = [];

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
    if (cmd instanceof DeleteParametersCommand) {
      const names = cmd.input.Names ?? [];
      const deleted = names.filter(name => this.store.delete(name));
      this.deleteBatches.push([...names]);
      return Promise.resolve({
        DeletedParameters: deleted,
        InvalidParameters: names.filter(name => !deleted.includes(name)),
      });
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

function newState(version = 'v9'): { st: ProtocolVersionState; ssm: FakeSsm; secrets: FakeSecrets } {
  const ssm = new FakeSsm();
  const secrets = new FakeSecrets();
  const st = new ProtocolVersionState(
    version,
    ssm as unknown as SSMClient,
    secrets as unknown as SecretsManagerClient,
    'dev',
  );
  return { st, ssm, secrets };
}

function newResolverState(config?: ResolverLayerConfig): { st: ResolverState; ssm: FakeSsm; secrets: FakeSecrets } {
  const ssm = new FakeSsm();
  const secrets = new FakeSecrets();
  const st = new ResolverState('dev', ssm as unknown as SSMClient, secrets as unknown as SecretsManagerClient, config);
  return { st, ssm, secrets };
}

describe('ProtocolVersionState param naming', () => {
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

describe('ProtocolVersionState outputs round-trip', () => {
  it('writes and reads back the portal', async () => {
    const { st } = newState();
    expect(await st.getPortal()).toBeUndefined();
    expect(await st.hasPortal()).toBe(false);
    await st.setPortal('0xabc');
    expect(await st.getPortal()).toBe('0xabc');
    expect(await st.hasPortal()).toBe(true);
  });

  it('round-trips the verifiers JSON', async () => {
    const { st } = newState();
    await st.setVerifiers({ frozenNotes: '0x01', frozenDeposit: '0x02', unprocessedDeposit: '0x03' });
    expect(await st.getVerifiers()).toEqual({ frozenNotes: '0x01', frozenDeposit: '0x02', unprocessedDeposit: '0x03' });
  });

  it('round-trips the aztec deployment JSON', async () => {
    const { st } = newState();
    const aztecDeployment = { chainId: '11155111', registry: '0xd', rollupVersion: '7' };
    await st.setAztecDeployment(aztecDeployment);
    expect(await st.getAztecDeployment()).toEqual(aztecDeployment);
  });

  it('round-trips l2-token / pcr0 / enclave-url', async () => {
    const { st } = newState();
    expect(await st.hasL2Token()).toBe(false);
    await st.setL2Token('0xtoken');
    await st.setPcr0('pcr');
    await st.setEnclaveUrl('http://h:8080/rpc');
    expect(await st.getL2Token()).toBe('0xtoken');
    expect(await st.getPcr0()).toBe('pcr');
    expect(await st.getEnclaveUrl()).toBe('http://h:8080/rpc');
    expect(await st.hasL2Token()).toBe(true);
  });

  it('overwrites outputs as String with Overwrite=true', async () => {
    const { st, ssm } = newState();
    await st.setPortal('0x1');
    await st.setPortal('0x2');
    expect(await st.getPortal()).toBe('0x2');
    expect(ssm.puts.every(p => p.name.endsWith('/portal') && p.type === 'String' && p.overwrite === true)).toBe(true);
  });
});

describe('ProtocolVersionState L2 accounts', () => {
  it('writes address (String) + secret (SecureString) with Overwrite=false and reads them back', async () => {
    const { st, ssm } = newState();
    await st.writeL2Account('operator', { address: '0xop', secret: '0xsec', salt: '0xsalt' });

    expect(await st.getL2AccountAddress('operator')).toBe('0xop');
    expect(await st.getL2AccountSecret('operator')).toEqual({ secret: '0xsec', salt: '0xsalt' });

    const addrPut = ssm.puts.find(p => p.name.endsWith('/l2-operator-account'));
    const secPut = ssm.puts.find(p => p.name.endsWith('/l2-operator-account-secret'));
    expect(addrPut).toMatchObject({ type: 'String', overwrite: false });
    expect(secPut).toMatchObject({ type: 'SecureString', overwrite: false });
  });

  it('keeps the roles in separate params', async () => {
    const { st } = newState();
    await st.writeL2Account('operator', { address: '0xop', secret: '0xsec', salt: '0xsalt' });
    expect(await st.getL2AccountAddress('resolver')).toBeUndefined();
    await st.writeL2Account('resolver', { address: '0xres', secret: '0xs2', salt: '0xt2' });
    expect(await st.getL2AccountAddress('operator')).toBe('0xop');
    expect(await st.getL2AccountAddress('resolver')).toBe('0xres');
  });

  it('fails loudly on a second writer (Overwrite=false race)', async () => {
    const { st } = newState();
    await st.writeL2Account('operator', { address: '0xop', secret: '0xsec', salt: '0xsalt' });
    await expect(st.writeL2Account('operator', { address: '0xother', secret: '0xs2', salt: '0xt2' })).rejects.toThrow(
      /already exists/,
    );
  });

  it('rejects a secret blob missing the salt field', async () => {
    const { st, ssm } = newState();
    ssm.seed(st.l2AccountSecretParam('operator'), JSON.stringify({ secret: '0xsec' }));
    await expect(st.getL2AccountSecret('operator')).rejects.toThrow(/missing secret\/salt/);
  });
});

describe('ProtocolVersionState shared L1 token + price feed', () => {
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
    await expect(st.token()).rejects.toThrow(/oxide protocol contracts/);
  });

  it('reads the price feed and points at the shared L1 deploy when missing', async () => {
    const { st, ssm } = newState();
    await expect(st.priceFeed()).rejects.toThrow(/oxide protocol contracts/);
    ssm.seed(st.l1Param('price-feed'), '0xfeed');
    expect(await st.priceFeed()).toBe('0xfeed');
  });
});

describe('ProtocolVersionState fee-juice claim store', () => {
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

describe('ProtocolVersionState required reads + deletes', () => {
  it('throws a pointed error on a missing required value', async () => {
    const { st } = newState();
    await expect(st.relayerKey()).rejects.toThrow(/relayer seed/);
  });

  it('points at the env-scoped command when no Aztec node is set', async () => {
    const { st } = newState();
    await expect(st.aztecNodeUrl()).rejects.toThrow(/resolver seed --env dev --aztec-node-url/);
  });

  it('throws a bootstrap pointer on a missing shared handle', async () => {
    const { st } = newState();
    await expect(st.chainId()).rejects.toThrow(/oxide-infra/);
  });

  it('deleteParam returns true when present and false when absent', async () => {
    const { st } = newState();
    await st.setPortal('0x1');
    expect(await st.deleteParam('portal')).toBe(true);
    expect(await st.deleteParam('portal')).toBe(false);
    expect(await st.getPortal()).toBeUndefined();
  });

  it('clearVersionParams removes the present keys and reports the full names', async () => {
    const { st, ssm } = newState('v9');
    await st.setEnclaveUrl('http://h/rpc');
    await st.setPcr0('pcr');
    // l2 accounts not set → not reported as cleared.
    const cleared = await st.clearVersionParams([...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS]);
    expect(cleared).toEqual(['/oxide/dev/versions/v9/enclave-url', '/oxide/dev/versions/v9/pcr0']);
    expect(await st.getEnclaveUrl()).toBeUndefined();
    expect(await st.getPcr0()).toBeUndefined();
    expect(ssm.deleteBatches).toHaveLength(1);
    expect(ssm.deleteBatches[0]).toHaveLength(HOST_OUTPUT_KEYS.length + L2_ACCOUNT_KEYS.length);
  });

  it('clearVersionParams batches more than ten names and de-duplicates inputs', async () => {
    const { st, ssm } = newState('v9');
    const keys = Array.from({ length: 12 }, (_, index) => `output-${index}`);
    for (const key of keys) {
      ssm.seed(st.versionParam(key), key);
    }
    expect(await st.clearVersionParams([...keys, keys[0]!])).toHaveLength(12);
    expect(ssm.deleteBatches.map(batch => batch.length)).toEqual([10, 2]);
  });

  it('a complete teardown also clears the L1/L2 outputs', async () => {
    const { st } = newState('v9');
    await st.setPortal('0xp');
    await st.setL2Token('0xt');
    await st.setVerifiers({ frozenNotes: '0xn', frozenDeposit: '0xm', unprocessedDeposit: '0xu' });
    await st.setAztecDeployment({ chainId: '31337', registry: '0xg', rollupVersion: '1' });
    await st.setDeploymentStartCheckpoint(42);
    const cleared = await st.clearVersionParams([...L1_L2_OUTPUT_KEYS]);
    expect(cleared.sort()).toEqual(
      [
        '/oxide/dev/versions/v9/aztec-deployment',
        '/oxide/dev/versions/v9/deployment-start-checkpoint',
        '/oxide/dev/versions/v9/l2-token',
        '/oxide/dev/versions/v9/portal',
        '/oxide/dev/versions/v9/verifiers',
      ].sort(),
    );
    expect(await st.hasPortal()).toBe(false);
    expect(await st.hasL2Token()).toBe(false);
    expect(await st.getDeploymentStartCheckpoint()).toBeUndefined();
  });
});

describe('ProtocolVersionState secrets', () => {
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

  it('returns undefined for an absent optional etherscan key', async () => {
    const { st } = newState();
    expect(await st.etherscanApiKey()).toBeUndefined();
  });

  it('surfaces a pointed error (not a raw SDK throw) for an absent required secret', async () => {
    const { st } = newState();
    await expect(st.l1RpcUrl()).rejects.toThrow(/Seed via/);
  });
});

describe('ResolverState default paths', () => {
  const hexKey = '0x' + 'a'.repeat(64);

  it('writes the resolver-owned handles into the resolver’s own prefix', async () => {
    const { st, ssm } = newResolverState();
    await st.setEnsNode('0xnode');
    await st.writeDomainOwner('0xowner');
    await st.writeContracts({
      accountRegistry: '0xreg',
      registrationController: '0xterms',
      paymaster: '0xpay',
      accountFactory: '0xfac',
      resolverProofVerifier: '0xver',
      depositFeeStore: '0xfee',
      entryPoint: '0xep',
    });
    expect(ssm.puts.map(p => p.name)).toEqual([
      '/oxide/dev/resolver/ens-node',
      '/oxide/dev/resolver/domain-owner',
      '/oxide/dev/resolver/account-registry',
      '/oxide/dev/resolver/registration-terms',
      '/oxide/dev/resolver/paymaster',
      '/oxide/dev/resolver/account-factory',
      '/oxide/dev/resolver/proof-verifier',
      '/oxide/dev/resolver/deposit-fee-store',
      '/oxide/dev/resolver/entry-point',
    ]);
  });

  it('names the relayer’s image repository in the relayer’s space, not the resolver’s', async () => {
    const { st, ssm } = newResolverState();
    ssm.seed('/oxide/dev/relayer/ecr/oxide-relayer-uri', '123.dkr.ecr.us-east-1.amazonaws.com/oxide-relayer');
    expect(await st.ecrRelayerUri()).toBe('123.dkr.ecr.us-east-1.amazonaws.com/oxide-relayer');
  });

  it('reads the protocol inputs and the manifest handles from oxide, and its keys from its own space', async () => {
    const { st, ssm, secrets } = newResolverState();
    ssm.seed('/oxide/dev/l1/chain-id', '11155111');
    ssm.seed('/oxide/dev/shared/env-manifest-bucket', 'oxide-dev-manifest');
    ssm.seed('/oxide/dev/shared/kms-key-arn', 'arn:aws:kms:us-east-1:123456789012:key/abc-123');
    ssm.seed('/oxide/dev/resolver/keys/resolver-record-owner/arn', 'arn:aws:kms:::key/1');
    secrets.seed('oxide/dev/l1-rpc-url', 'https://node.example/key');
    secrets.seed('oxide/dev/portal-deployer-key', hexKey);

    expect(await st.chainId()).toBe('11155111');
    expect(await st.envManifestBucket()).toBe('oxide-dev-manifest');
    expect(await st.kmsKeyArn()).toBe('arn:aws:kms:us-east-1:123456789012:key/abc-123');
    expect(await st.signingKeyArn('resolver-record-owner')).toBe('arn:aws:kms:::key/1');
    expect(await st.l1RpcUrl()).toBe('https://node.example/key');
    expect(await st.deployerKey()).toBe(hexKey);
  });

  it('reads the resolver-owned secrets from its own scope', async () => {
    const { st, secrets } = newResolverState();
    secrets.seed('oxide/dev/resolver/bundler-key', hexKey);
    secrets.seed('oxide/dev/resolver/db-url', 'postgres://db/oxide');
    expect(await st.bundlerKey()).toBe(hexKey);
    expect(await st.resolverDbUrl()).toBe('postgres://db/oxide');
  });
});

describe('ResolverState lifecycle record', () => {
  it('has no live version/deployment and no staged services before the first apply', async () => {
    const { st } = newResolverState();
    expect(await st.getLiveVersion()).toBeUndefined();
    expect(await st.getLiveDeploymentId()).toBeUndefined();
    expect(await st.getPendingCutover()).toBeUndefined();
    expect(await st.getStagedServices()).toBeUndefined();
  });

  it('round-trips and idempotently clears the cutover intent marker', async () => {
    const { st } = newResolverState();
    const pending = { version: 'v4', deploymentId: 'v4-20260825t040735068z' };
    await st.writePendingCutover(pending);
    expect(await st.getPendingCutover()).toEqual(pending);
    expect(await st.deletePendingCutover()).toBe(true);
    expect(await st.deletePendingCutover()).toBe(false);
  });

  it('clears the live marker idempotently for last-version environment retirement', async () => {
    const { st } = newResolverState();
    await st.writeLiveVersion('v4');
    await st.writeLiveDeploymentId('v4-20260825t040735068z');
    expect(await st.getLiveVersion()).toBe('v4');
    expect(await st.getLiveDeploymentId()).toBe('v4-20260825t040735068z');
    expect(await st.deleteLiveVersion()).toBe(true);
    expect(await st.deleteLiveVersion()).toBe(false);
    expect(await st.deleteLiveDeploymentId()).toBe(true);
    expect(await st.deleteLiveDeploymentId()).toBe(false);
    expect(await st.getLiveVersion()).toBeUndefined();
    expect(await st.getLiveDeploymentId()).toBeUndefined();
  });

  it('round-trips the host and images an apply staged, in the resolver’s own prefix', async () => {
    const { st, ssm } = newResolverState();
    const staged = { serviceHostInstanceId: 'i-abc', resolverImage: 'repo/resolver:dev-1', accountImage: '' };
    await st.writeStagedServices(staged);
    expect(ssm.puts.map(p => p.name)).toEqual([
      '/oxide/dev/resolver/staged/svc-host-instance-id',
      '/oxide/dev/resolver/staged/resolver-image',
      '/oxide/dev/resolver/staged/account-image',
    ]);
    expect(await st.getStagedServices()).toEqual(staged);
  });

  it('clears every staged resolver service marker in one batch', async () => {
    const { st, ssm } = newResolverState();
    await st.writeStagedServices({ serviceHostInstanceId: 'i-abc', resolverImage: 'resolver:one', accountImage: '' });

    expect(await st.clearStagedServices()).toEqual([
      '/oxide/dev/resolver/staged/svc-host-instance-id',
      '/oxide/dev/resolver/staged/resolver-image',
      '/oxide/dev/resolver/staged/account-image',
    ]);
    expect(ssm.deleteBatches).toEqual([
      [
        '/oxide/dev/resolver/staged/svc-host-instance-id',
        '/oxide/dev/resolver/staged/resolver-image',
        '/oxide/dev/resolver/staged/account-image',
      ],
    ]);
    expect(await st.getStagedServices()).toBeUndefined();
  });

  it('treats a partial staged record as absent', async () => {
    const { st, ssm } = newResolverState();
    ssm.seed('/oxide/dev/resolver/staged/svc-host-instance-id', 'i-abc');
    expect(await st.getStagedServices()).toBeUndefined();
  });
});

describe('staged version discovery', () => {
  it('treats any non-seed version state as standing and ignores retained seed inputs', () => {
    expect(
      stagedVersionsFromParameterNames([
        '/oxide/dev/versions/v-seeded/rollup-version',
        '/oxide/dev/versions/v-seeded/relayer-address',
        '/oxide/dev/versions/v-portal/portal',
        '/oxide/dev/versions/v-ledger/ledger/deploy-portal',
        '/oxide/dev/versions/v-published/published-manifest-deployment',
        '/oxide/dev/shared/something',
      ]),
    ).toEqual(['v-ledger', 'v-portal', 'v-published']);
  });
});

describe('ResolverState configured paths', () => {
  const hexKey = '0x' + 'b'.repeat(64);
  const config: ResolverLayerConfig = resolverLayerConfigFor('dev', {
    resolver: { paramPrefix: '/oxide-elsewhere/dev/shared', secretPrefix: 'oxide-elsewhere/dev' },
  });

  it('moves what the resolver owns and leaves oxide’s inputs where they are', async () => {
    const { st, ssm, secrets } = newResolverState(config);
    await st.setEnsNode('0xnode');
    expect(ssm.puts.map(p => p.name)).toEqual(['/oxide-elsewhere/dev/shared/ens-node']);

    secrets.seed('oxide-elsewhere/dev/record-owner-key', hexKey);
    expect(await st.resolverRecordOwnerKey()).toBe(hexKey);

    ssm.seed('/oxide/dev/l1/chain-id', '1');
    secrets.seed('oxide/dev/l1-rpc-url', 'https://node.example/key');
    expect(await st.chainId()).toBe('1');
    expect(await st.l1RpcUrl()).toBe('https://node.example/key');
  });

  it('reports the moved paths in its errors, so a misconfigured prefix is visible', async () => {
    const { st } = newResolverState(config);
    await expect(st.resolverServiceUrl()).rejects.toThrow('/oxide-elsewhere/dev/shared/service-url');
    await expect(st.bundlerKey()).rejects.toThrow('oxide-elsewhere/dev/bundler-key');
  });
});

describe('ResolverState relayer secrets', () => {
  it('reads and validates the optional prover node URL', async () => {
    const { st, secrets } = newResolverState();
    secrets.seed('oxide/dev/relayer/prover-node-url', '  https://prover.example/rpc  ');
    expect(await st.proverNodeUrl()).toBe('https://prover.example/rpc');
  });

  it('returns undefined when the optional prover node URL is absent', async () => {
    const { st } = newResolverState();
    expect(await st.proverNodeUrl()).toBeUndefined();
  });

  it('rejects a non-http prover node URL', async () => {
    const { st, secrets } = newResolverState();
    secrets.seed('oxide/dev/relayer/prover-node-url', 'ftp://nope');
    await expect(st.proverNodeUrl()).rejects.toThrow(/http/);
  });
});

describe('ProtocolVersionState.readDeployment', () => {
  function seedOutputs(st: ProtocolVersionState, ssm: { seed: (name: string, value: string) => void }): void {
    ssm.seed(st.versionParam('portal'), '0xportal');
    ssm.seed(st.versionParam('pool'), '0xpool');
    ssm.seed(st.versionParam('deposit-subsidy-manager'), '0xsubsidy');
    ssm.seed(st.versionParam('withdrawal-subsidy-manager'), '0xexitsubsidy');
    ssm.seed(st.versionParam('l2-token'), '0xl2');
    ssm.seed(
      st.versionParam('verifiers'),
      JSON.stringify({ frozenNotes: '0xfn', frozenDeposit: '0xfm', unprocessedDeposit: '0xfu' }),
    );
    ssm.seed(st.versionParam('pcr0'), 'pcr0val');
    ssm.seed(st.versionParam('enclave-url'), 'http://h/rpc');
    ssm.seed(
      st.versionParam('aztec-deployment'),
      JSON.stringify({ inbox: '0xi', outbox: '0xo', rollup: '0xr', registry: '0xg', rollupVersion: '42' }),
    );
  }

  it('aggregates the per-version outputs into one tuple', async () => {
    const { st, ssm } = newState('v9');
    seedOutputs(st, ssm);
    ssm.seed(st.relayerVersionParam('relayer-address'), '0xrelayer');
    ssm.seed(st.versionParam('operation-executor'), '0xexecutor');
    ssm.seed(st.versionParam('first-prover-proof-submitter'), '0xsubmitter');
    ssm.seed(st.versionParam('fpc-funder'), '0xfunder');
    ssm.seed(st.versionParam('fpc-beneficiary'), `0x${'11'.repeat(32)}`);

    expect(await st.readDeployment()).toEqual({
      portal: '0xportal',
      pool: '0xpool',
      depositSubsidyManager: '0xsubsidy',
      withdrawalSubsidyManager: '0xexitsubsidy',
      l2Token: '0xl2',
      frozenNotesRefundVerifier: '0xfn',
      frozenDepositRefundVerifier: '0xfm',
      unprocessedDepositRefundVerifier: '0xfu',
      pcr0: 'pcr0val',
      enclaveUrl: 'http://h/rpc',
      rollupVersion: '42',
      relayerAddress: '0xrelayer',
      operationExecutor: '0xexecutor',
      firstProverProofSubmitter: '0xsubmitter',
      fpcFunder: '0xfunder',
      fpcBeneficiary: `0x${'11'.repeat(32)}`,
    });
  });

  it('omits relayerAddress when no relayer has been seeded for the version', async () => {
    const { st, ssm } = newState('v9');
    seedOutputs(st, ssm);
    const tuple = await st.readDeployment();
    expect(tuple.portal).toBe('0xportal');
    expect('relayerAddress' in tuple).toBe(false);
    expect('operationExecutor' in tuple).toBe(false);
    expect('firstProverProofSubmitter' in tuple).toBe(false);
  });
});

describe('ProtocolVersionState relayer key', () => {
  it('round-trips the key (SecureString) + derived address', async () => {
    const { st } = newState('v9');
    await st.writeRelayerKey('0x' + 'a'.repeat(64), '0xrelayer');
    expect(await st.relayerKey()).toBe('0x' + 'a'.repeat(64));
    expect(await st.getRelayerAddress()).toBe('0xrelayer');
  });

  it('keeps the version’s signer in the relayer’s space, not the protocol’s version space', async () => {
    const { st, ssm } = newState('v9');
    await st.writeRelayerKey('0x' + 'a'.repeat(64), '0xrelayer');
    expect(ssm.puts.map(p => p.name)).toEqual([
      '/oxide/dev/relayer/versions/v9/relayer-key',
      '/oxide/dev/relayer/versions/v9/relayer-address',
    ]);
  });

  it('points at the seed command when the key is missing', async () => {
    const { st } = newState('v9');
    expect(await st.getRelayerKey()).toBeUndefined();
    await expect(st.relayerKey()).rejects.toThrow(/seed --env dev --version v9 --relayer-key/);
  });

  it('rejects a malformed stored key', async () => {
    const { st, ssm } = newState('v9');
    ssm.seed(st.relayerVersionParam('relayer-key'), '0xdead');
    await expect(st.getRelayerKey()).rejects.toThrow(/private key/);
  });
});

describe('ProtocolVersionState FPC beneficiary', () => {
  const value = `0x${'11'.repeat(32)}`;

  it('round-trips the beneficiary portal-contracts baked', async () => {
    const { st } = newState('v9');
    await st.writeFpcBeneficiary(value);
    expect(await st.getFpcBeneficiary()).toBe(value);
  });

  it('is absent until portal-contracts records it', async () => {
    const { st } = newState('v9');
    expect(await st.getFpcBeneficiary()).toBeUndefined();
  });

  it('rejects a malformed stored value', async () => {
    const { st, ssm } = newState('v9');
    ssm.seed(st.versionParam('fpc-beneficiary'), '0xdead');
    await expect(st.getFpcBeneficiary()).rejects.toThrow(/bytes32/);
  });

  it('reads the env ClaimFPC block from the resolver scope', async () => {
    const { st, ssm } = newState('v9');
    ssm.seed('/oxide/dev/resolver/claim-fpc', '{"beneficiary":"0x1"}');
    expect(await st.claimFpc()).toBe('{"beneficiary":"0x1"}');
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
