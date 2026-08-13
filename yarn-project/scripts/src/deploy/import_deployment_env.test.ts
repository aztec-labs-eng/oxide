import { VersionState } from '@oxide/deploy-lib/state.js';

import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, PutParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';

import { L1_IMPORT_KEYS, VERSION_IMPORT_KEYS, applyImport, planImport } from './import_deployment_env.js';

/** In-memory SSM stand-in covering the Get/Put commands the import drives. */
class FakeSsm {
  readonly store = new Map<string, string>();

  send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof GetParameterCommand) {
      const name = cmd.input.Name!;
      const value = this.store.get(name);
      if (value === undefined) {
        return Promise.reject(named('ParameterNotFound', `no such parameter ${name}`));
      }
      return Promise.resolve({ Parameter: { Value: value } });
    }
    if (cmd instanceof PutParameterCommand) {
      this.store.set(cmd.input.Name!, cmd.input.Value!);
      return Promise.resolve({});
    }
    return Promise.reject(new Error(`unexpected command ${(cmd as object).constructor.name}`));
  }
}

function named(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

const noSecrets = { send: () => Promise.reject(new Error('secrets not used by import')) } as unknown;

function makeState(deploymentEnv: 'dev' | 'staging', ssm: FakeSsm): VersionState {
  return new VersionState('v4', ssm as unknown as SSMClient, noSecrets as SecretsManagerClient, deploymentEnv);
}

/** A fully-deployed source: chain-id + every importable key. */
function seededSource(): FakeSsm {
  const ssm = new FakeSsm();
  ssm.store.set('/oxide/dev/l1/chain-id', '11155111');
  for (const key of L1_IMPORT_KEYS) {
    ssm.store.set(`/oxide/dev/l1/${key}`, `0x${key}`);
  }
  for (const key of VERSION_IMPORT_KEYS) {
    ssm.store.set(`/oxide/dev/versions/v4/${key}`, `${key}-value`);
  }
  return ssm;
}

function emptyTarget(): FakeSsm {
  const ssm = new FakeSsm();
  ssm.store.set('/oxide/staging/l1/chain-id', '11155111');
  return ssm;
}

describe('planImport', () => {
  it('plans a write for every importable key against an empty target', async () => {
    const items = await planImport(makeState('dev', seededSource()), makeState('staging', emptyTarget()));
    expect(items).toHaveLength(L1_IMPORT_KEYS.length + VERSION_IMPORT_KEYS.length);
    expect(items.every(i => i.action === 'write')).toBe(true);
  });

  it('never plans pcr0 / enclave-url / operator / chain-id copies', () => {
    const keys = [...L1_IMPORT_KEYS, ...VERSION_IMPORT_KEYS] as readonly string[];
    for (const excluded of ['pcr0', 'enclave-url', 'l2-operator-account', 'l2-operator-account-secret', 'chain-id']) {
      expect(keys).not.toContain(excluded);
    }
  });

  it('marks equal target values skip-equal and differing ones conflict', async () => {
    const target = emptyTarget();
    target.store.set('/oxide/staging/versions/v4/portal', 'portal-value');
    target.store.set('/oxide/staging/versions/v4/l2-token', 'something-else');
    const items = await planImport(makeState('dev', seededSource()), makeState('staging', target));
    expect(items.find(i => i.key === 'portal')?.action).toBe('skip-equal');
    expect(items.find(i => i.key === 'l2-token')?.action).toBe('conflict');
  });

  it('refuses a chain-id mismatch', async () => {
    const target = new FakeSsm();
    target.store.set('/oxide/staging/l1/chain-id', '31337');
    await expect(planImport(makeState('dev', seededSource()), makeState('staging', target))).rejects.toThrow(
      /chain-id mismatch/,
    );
  });

  it('refuses a source missing required keys, listing them', async () => {
    const source = seededSource();
    source.store.delete('/oxide/dev/versions/v4/portal');
    await expect(planImport(makeState('dev', source), makeState('staging', emptyTarget()))).rejects.toThrow(
      /missing required state[\s\S]*\/oxide\/dev\/versions\/v4\/portal/,
    );
  });

  it('tolerates a missing rollup-version (optional pin)', async () => {
    const source = seededSource();
    source.store.delete('/oxide/dev/versions/v4/rollup-version');
    const items = await planImport(makeState('dev', source), makeState('staging', emptyTarget()));
    expect(items.find(i => i.key === 'rollup-version')).toBeUndefined();
  });

  it('tolerates a missing fpc-beneficiary (pre-feature source)', async () => {
    const source = seededSource();
    source.store.delete('/oxide/dev/versions/v4/fpc-beneficiary');
    const items = await planImport(makeState('dev', source), makeState('staging', emptyTarget()));
    expect(items.find(i => i.key === 'fpc-beneficiary')).toBeUndefined();
  });
});

describe('applyImport', () => {
  it('writes planned values to the target paths and skips equal ones', async () => {
    const sourceState = makeState('dev', seededSource());
    const targetSsm = emptyTarget();
    targetSsm.store.set('/oxide/staging/versions/v4/portal', 'portal-value');
    const targetState = makeState('staging', targetSsm);

    const items = await planImport(sourceState, targetState);
    await applyImport(targetState, items, false);

    expect(targetSsm.store.get('/oxide/staging/l1/cert-manager')).toBe('0xcert-manager');
    expect(targetSsm.store.get('/oxide/staging/versions/v4/l2-token')).toBe('l2-token-value');
    expect(targetSsm.store.get('/oxide/staging/versions/v4/portal')).toBe('portal-value');
  });

  it('refuses conflicts without --force and overwrites with it', async () => {
    const sourceState = makeState('dev', seededSource());
    const targetSsm = emptyTarget();
    targetSsm.store.set('/oxide/staging/versions/v4/portal', 'stale-portal');
    const targetState = makeState('staging', targetSsm);

    const items = await planImport(sourceState, targetState);
    await expect(applyImport(targetState, items, false)).rejects.toThrow(/--force/);
    await applyImport(targetState, items, true);
    expect(targetSsm.store.get('/oxide/staging/versions/v4/portal')).toBe('portal-value');
  });
});
