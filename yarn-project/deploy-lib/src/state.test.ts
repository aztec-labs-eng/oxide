import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';

import { DeploymentEnvState } from './deployment_env_state.js';
import {
  HOST_OUTPUT_KEYS,
  L1_L2_OUTPUT_KEYS,
  L2_ACCOUNT_KEYS,
  VersionState,
  isParameterNotFound,
  isSecretNotFound,
} from './state.js';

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

function newDeploymentEnvState(): { st: DeploymentEnvState; ssm: FakeSsm; secrets: FakeSecrets } {
  const ssm = new FakeSsm();
  const secrets = new FakeSecrets();
  const st = new DeploymentEnvState('dev', ssm as unknown as SSMClient, secrets as unknown as SecretsManagerClient);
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

describe('VersionState outputs round-trip', () => {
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

  it('round-trips the linked verifier libraries', async () => {
    const { st } = newState();
    const libraries = [
      'src/generated/FrozenNotesRefundVerifier.sol:RelationsLib:0x0000000000000000000000000000000000000001',
    ];
    await st.setVerifiers({ frozenNotes: '0x01', frozenDeposit: '0x02', unprocessedDeposit: '0x03', libraries });
    expect((await st.getVerifiers())?.libraries).toEqual(libraries);
  });

  it('round-trips the aztec deployment JSON', async () => {
    const { st } = newState();
    const aztecDeployment = { registry: '0xd', rollupVersion: '7' };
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

describe('VersionState L2 accounts', () => {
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

describe('VersionState shared L1 token + price feed', () => {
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

  it('reads the price feed and points at the shared L1 deploy when missing', async () => {
    const { st, ssm } = newState();
    await expect(st.priceFeed()).rejects.toThrow(/shared-l1\.sh/);
    ssm.seed(st.l1Param('price-feed'), '0xfeed');
    expect(await st.priceFeed()).toBe('0xfeed');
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

describe('VersionState required reads + deletes', () => {
  it('throws a pointed error on a missing required value', async () => {
    const { st } = newState();
    await expect(st.aztecNodeUrl()).rejects.toThrow(/empty or missing/);
  });

  it('throws a bootstrap pointer on a missing shared handle', async () => {
    const { st } = newState();
    await expect(st.chainId()).rejects.toThrow(/oxide-infra/);
  });

  it('deleteVersionParam returns true when present and false when absent', async () => {
    const { st } = newState();
    await st.setPortal('0x1');
    expect(await st.deleteVersionParam('portal')).toBe(true);
    expect(await st.deleteVersionParam('portal')).toBe(false);
    expect(await st.getPortal()).toBeUndefined();
  });

  it('clearVersionParams removes the present keys and reports the full names', async () => {
    const { st } = newState('v9');
    await st.setEnclaveUrl('http://h/rpc');
    await st.setPcr0('pcr');
    // l2 accounts not set → not reported as cleared.
    const cleared = await st.clearVersionParams([...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS]);
    expect(cleared).toEqual(['/oxide/dev/versions/v9/enclave-url', '/oxide/dev/versions/v9/pcr0']);
    expect(await st.getEnclaveUrl()).toBeUndefined();
    expect(await st.getPcr0()).toBeUndefined();
  });

  it('a complete teardown also clears the L1/L2 outputs', async () => {
    const { st } = newState('v9');
    await st.setPortal('0xp');
    await st.setL2Token('0xt');
    await st.setPlainWithdrawalExecutor('0xe');
    await st.putVersionParam('l2-instantiation', 'old', false);
    await st.clearVersionParams([...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS]);
    expect(await st.getVersionParam('l2-instantiation')).toBe('old');
    await st.setVerifiers({ frozenNotes: '0xn', frozenDeposit: '0xm', unprocessedDeposit: '0xu' });
    await st.setAztecDeployment({ registry: '0xg', rollupVersion: '1' });
    const cleared = await st.clearVersionParams([...L1_L2_OUTPUT_KEYS]);
    expect(cleared.sort()).toEqual(
      [
        '/oxide/dev/versions/v9/aztec-deployment',
        '/oxide/dev/versions/v9/l2-token',
        '/oxide/dev/versions/v9/l2-instantiation',
        '/oxide/dev/versions/v9/plain-withdrawal-executor',
        '/oxide/dev/versions/v9/portal',
        '/oxide/dev/versions/v9/verifiers',
      ].sort(),
    );
    expect(await st.hasPortal()).toBe(false);
    expect(await st.hasL2Token()).toBe(false);
    expect(await st.getPlainWithdrawalExecutor()).toBeUndefined();
    await st.putVersionParam('l2-instantiation', 'new', false);
    expect(await st.getVersionParam('l2-instantiation')).toBe('new');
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

  it('returns undefined for an absent optional etherscan key', async () => {
    const { st } = newState();
    expect(await st.etherscanApiKey()).toBeUndefined();
  });

  it('surfaces a pointed error (not a raw SDK throw) for an absent required secret', async () => {
    const { st } = newState();
    await expect(st.l1RpcUrl()).rejects.toThrow(/Seed via/);
  });
});

describe('DeploymentEnvState relayer secrets', () => {
  it('returns undefined for an absent Aztec node API key', async () => {
    const { st } = newDeploymentEnvState();
    expect(await st.aztecNodeApiKey()).toBeUndefined();
  });

  it('trims a seeded Aztec node API key', async () => {
    const { st, secrets } = newDeploymentEnvState();
    secrets.seed('oxide/dev/aztec-node-api-key', '  a-key-value\n');
    expect(await st.aztecNodeApiKey()).toBe('a-key-value');
  });

  it('treats a blank Aztec node API key as absent', async () => {
    const { st, secrets } = newDeploymentEnvState();
    secrets.seed('oxide/dev/aztec-node-api-key', '   ');
    expect(await st.aztecNodeApiKey()).toBeUndefined();
  });

  it('reads and validates the optional prover node URL', async () => {
    const { st, secrets } = newDeploymentEnvState();
    secrets.seed('oxide/dev/prover-node-url', '  https://prover.example/rpc  ');
    expect(await st.proverNodeUrl()).toBe('https://prover.example/rpc');
  });

  it('returns undefined when the optional prover node URL is absent', async () => {
    const { st } = newDeploymentEnvState();
    expect(await st.proverNodeUrl()).toBeUndefined();
  });

  it('rejects a non-http prover node URL', async () => {
    const { st, secrets } = newDeploymentEnvState();
    secrets.seed('oxide/dev/prover-node-url', 'ftp://nope');
    await expect(st.proverNodeUrl()).rejects.toThrow(/http/);
  });
});

describe('VersionState.readDeployment', () => {
  function seedOutputs(st: VersionState, ssm: { seed: (name: string, value: string) => void }): void {
    ssm.seed(st.versionParam('portal'), '0xportal');
    ssm.seed(st.versionParam('deposit-subsidy'), '0xsubsidy');
    ssm.seed(st.versionParam('withdrawal-subsidy'), '0xexitsubsidy');
    ssm.seed(st.versionParam('prover-subsidy'), '0xproversubsidy');
    ssm.seed(st.versionParam('l2-token'), '0xl2');
    ssm.seed(st.versionParam('l2-broadcaster'), '0xpub');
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
    ssm.seed(st.versionParam('relayer-address'), '0xrelayer');
    ssm.seed(st.versionParam('operation-executor'), '0xexecutor');
    ssm.seed(st.versionParam('first-prover-proof-submitter'), '0xsubmitter');
    ssm.seed(st.versionParam('fpc-funder'), '0xfunder');
    ssm.seed(st.versionParam('fpc-beneficiary'), `0x${'11'.repeat(32)}`);
    ssm.seed(st.versionParam('swap-escrow-factory'), '0xfactory');
    ssm.seed(st.versionParam('deposit-sipa-implementation'), '0xdepositimpl');
    ssm.seed(st.versionParam('registration-sipa-implementation'), '0xregistrationimpl');
    ssm.seed(st.versionParam('update-metadata-sipa-implementation'), '0xupdateimpl');

    expect(await st.readDeployment()).toEqual({
      portal: '0xportal',
      depositSubsidy: '0xsubsidy',
      withdrawalSubsidy: '0xexitsubsidy',
      proverSubsidy: '0xproversubsidy',
      l2Token: '0xl2',
      l2Broadcaster: '0xpub',
      frozenNotesRefundVerifier: '0xfn',
      frozenDepositRefundVerifier: '0xfm',
      unprocessedDepositRefundVerifier: '0xfu',
      pcr0: 'pcr0val',
      enclaveUrl: 'http://h/rpc',
      rollupVersion: '42',
      relayerAddress: '0xrelayer',
      operationExecutor: '0xexecutor',
      firstProverProofSubmitter: '0xsubmitter',
      depositSIPAImplementation: '0xdepositimpl',
      registrationSIPAImplementation: '0xregistrationimpl',
      updateMetadataSIPAImplementation: '0xupdateimpl',
      fpcFunder: '0xfunder',
      fpcBeneficiary: `0x${'11'.repeat(32)}`,
      swapEscrowFactory: '0xfactory',
    });
  });

  it('surfaces a pointed error when the relayer key was never seeded', async () => {
    const { st, ssm } = newState('v9');
    seedOutputs(st, ssm);
    await expect(st.readDeployment()).rejects.toThrow(/--relayer-key/);
  });

  it('omits relayerAddress when the deployment env profile has no relayer', async () => {
    const { st, ssm } = newState('v9');
    seedOutputs(st, ssm);
    const tuple = await st.readDeployment({ requireRelayer: false });
    expect(tuple.portal).toBe('0xportal');
    expect('relayerAddress' in tuple).toBe(false);
    expect('operationExecutor' in tuple).toBe(false);
    expect('firstProverProofSubmitter' in tuple).toBe(false);
    expect('depositSIPAImplementation' in tuple).toBe(false);
    expect('registrationSIPAImplementation' in tuple).toBe(false);
    expect('updateMetadataSIPAImplementation' in tuple).toBe(false);
    expect('swapEscrowFactory' in tuple).toBe(false);
  });
});

describe('VersionState swap escrow factory', () => {
  it('round-trips the seeded factory address', async () => {
    const { st } = newState('v9');
    expect(await st.getSwapEscrowFactory()).toBeUndefined();
    await st.setSwapEscrowFactory(`0x${'ab'.repeat(20)}`);
    expect(await st.getSwapEscrowFactory()).toBe(`0x${'ab'.repeat(20)}`);
  });
});

describe('VersionState relayer key', () => {
  it('round-trips the key (SecureString) + derived address', async () => {
    const { st } = newState('v9');
    await st.writeRelayerKey('0x' + 'a'.repeat(64), '0xrelayer');
    expect(await st.relayerKey()).toBe('0x' + 'a'.repeat(64));
    expect(await st.getRelayerAddress()).toBe('0xrelayer');
  });

  it('points at the seed command when the key is missing', async () => {
    const { st } = newState('v9');
    expect(await st.getRelayerKey()).toBeUndefined();
    await expect(st.relayerKey()).rejects.toThrow(/seed --deployment-env dev --version v9 --relayer-key/);
  });

  it('rejects a malformed stored key', async () => {
    const { st, ssm } = newState('v9');
    ssm.seed(st.versionParam('relayer-key'), '0xdead');
    await expect(st.getRelayerKey()).rejects.toThrow(/private key/);
  });
});

describe('VersionState FPC beneficiary', () => {
  const value = `0x${'11'.repeat(32)}`;

  it('round-trips the value', async () => {
    const { st } = newState('v9');
    await st.writeFpcBeneficiary(value, '0x07');
    expect(await st.fpcBeneficiary()).toBe(value);
    expect(await st.getFpcBeneficiarySalt()).toBe('0x07');
  });

  it('points at 01-l1 when the value is missing', async () => {
    const { st } = newState('v9');
    expect(await st.getFpcBeneficiary()).toBeUndefined();
    await expect(st.fpcBeneficiary()).rejects.toThrow(/01-l1 derives it/);
  });

  it('round-trips the ClaimFPC inputs on the shared scope, hash as a SecureString', async () => {
    const { st, ssm } = newState('v9');
    expect(await st.getClaimFpcInputs()).toBeUndefined();
    await expect(st.claimFpcInputs()).rejects.toThrow(/--claim-fpc-class-id/);
    const inputs = { classId: '0x01', passwordHash: '0x02', salt: '0x03' };
    await st.writeClaimFpcInputs(inputs);
    expect(await st.claimFpcInputs()).toEqual(inputs);
    expect(ssm.puts.find(p => p.name.endsWith('/claim-fpc/password-hash'))).toMatchObject({ type: 'SecureString' });
    expect(ssm.puts.find(p => p.name.endsWith('/claim-fpc/class-id'))).toMatchObject({ type: 'String' });
    expect(ssm.puts.find(p => p.name.endsWith('/claim-fpc/salt'))).toMatchObject({ type: 'String' });
  });

  it('rejects a malformed stored value', async () => {
    const { st, ssm } = newState('v9');
    ssm.seed(st.versionParam('fpc-beneficiary'), '0xdead');
    await expect(st.getFpcBeneficiary()).rejects.toThrow(/bytes32/);
  });
});

describe('VersionState FPC beneficiary burn log', () => {
  const value = `0x${'11'.repeat(32)}`;
  const rec = { beneficiary: value, portal: '0xp1', fpcFunder: '0xf1', version: 'v9' };

  it('is empty before the first 01-l1', async () => {
    const { st } = newState('v9');
    expect(await st.getFpcBeneficiaryBurns()).toEqual([]);
  });

  it('round-trips a burn including the eligibility constants', async () => {
    const { st } = newState('v9');
    await st.recordFpcBeneficiaryBurn({ ...rec, nameRegistry: '0xreg', domainOwner: '0xowner' });
    expect(await st.getFpcBeneficiaryBurns()).toEqual([{ ...rec, nameRegistry: '0xreg', domainOwner: '0xowner' }]);
  });

  it('is env-scoped, so a teardown of the version params cannot clear it', async () => {
    const { st, ssm } = newState('v9');
    await st.recordFpcBeneficiaryBurn(rec);
    expect(ssm.puts.map(p => p.name)).toContain(st.sharedParam('fpc-beneficiary-burns'));
    await st.clearVersionParams([...L1_L2_OUTPUT_KEYS]);
    expect(await st.getFpcBeneficiaryBurns()).toHaveLength(1);
  });

  it('is idempotent on (beneficiary, portal)', async () => {
    const { st } = newState('v9');
    await st.recordFpcBeneficiaryBurn(rec);
    await st.recordFpcBeneficiaryBurn({ ...rec, beneficiary: value.toUpperCase().replace('0X', '0x') });
    expect(await st.getFpcBeneficiaryBurns()).toHaveLength(1);
  });

  it('keeps both records when the same beneficiary is reused on a new portal', async () => {
    const { st } = newState('v9');
    await st.recordFpcBeneficiaryBurn(rec);
    await st.recordFpcBeneficiaryBurn({ ...rec, portal: '0xp2', fpcFunder: '0xf2', version: 'v10' });
    expect(await st.getFpcBeneficiaryBurns()).toHaveLength(2);
  });

  it('rejects a stored value that is not a JSON array', async () => {
    const { st, ssm } = newState('v9');
    ssm.seed(st.sharedParam('fpc-beneficiary-burns'), '{}');
    await expect(st.getFpcBeneficiaryBurns()).rejects.toThrow(/not a JSON array/);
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
    ssm.seed('/oxide/dev/versions/v9/swap-escrow-factory', 'legacy-factory');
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
    expect(await st.getSwapEscrowFactory()).toBeUndefined();
    expect(ssm.puts).toHaveLength(0);
  });
});
