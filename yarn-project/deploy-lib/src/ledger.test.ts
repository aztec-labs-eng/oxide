import { describe, expect, it } from '@jest/globals';

import { Ledger, type LedgerStore, hashInputs } from './ledger.js';

/** In-memory stand-in for the version-scoped parameter store, with the same absent-key compare-and-set. */
class FakeStore implements LedgerStore {
  readonly params = new Map<string, string>();

  getVersionParam(key: string): Promise<string | undefined> {
    return Promise.resolve(this.params.get(key));
  }
  putVersionParam(key: string, value: string): Promise<void> {
    this.params.set(key, value);
    return Promise.resolve();
  }
  putVersionParamIfAbsent(key: string, value: string): Promise<boolean> {
    if (this.params.has(key)) {
      return Promise.resolve(false);
    }
    this.params.set(key, value);
    return Promise.resolve(true);
  }
  deleteVersionParam(key: string): Promise<boolean> {
    return Promise.resolve(this.params.delete(key));
  }
}

const INPUTS = { chainId: '11155111', token: '0xtoken' };

function newLedger(): { ledger: Ledger; store: FakeStore } {
  const store = new FakeStore();
  return { ledger: new Ledger(store), store };
}

describe('Ledger paths', () => {
  it('scopes each task under the version ledger prefix', () => {
    const { ledger } = newLedger();
    expect(ledger.key('deploy-portal')).toBe('ledger/deploy-portal');
  });
});

describe('Ledger claim', () => {
  it('claims an unrecorded task and marks it running before any work', async () => {
    const { ledger, store } = newLedger();
    const claim = await ledger.claim('deploy-portal', INPUTS);

    expect(claim).toBeDefined();
    const entry = JSON.parse(store.params.get('ledger/deploy-portal')!);
    expect(entry.status).toBe('running');
    expect(entry.outputs).toBeUndefined();
    expect(entry.runId).toBe(claim!.runId);
  });

  it('records outputs and the completion only when complete is called', async () => {
    const { ledger, store } = newLedger();
    const claim = await ledger.claim('deploy-portal', INPUTS);
    await claim!.complete({ portal: '0xportal' });

    const entry = JSON.parse(store.params.get('ledger/deploy-portal')!);
    expect(entry.status).toBe('complete');
    expect(entry.outputs).toEqual({ portal: '0xportal' });
    expect(entry.completedAt).toBeDefined();
  });

  it('skips a task already complete for the same inputs', async () => {
    const { ledger } = newLedger();
    await (await ledger.claim('deploy-portal', INPUTS))!.complete({ portal: '0xportal' });

    expect(await ledger.claim('deploy-portal', INPUTS)).toBeUndefined();
  });

  it('re-runs a complete task when a declared input changed', async () => {
    const { ledger } = newLedger();
    await (await ledger.claim('deploy-portal', INPUTS))!.complete({ portal: '0xportal' });

    const again = await ledger.claim('deploy-portal', { ...INPUTS, token: '0xother' });
    expect(again).toBeDefined();
  });

  it('re-runs a complete task under force even with unchanged inputs', async () => {
    const { ledger } = newLedger();
    await (await ledger.claim('deploy-portal', INPUTS))!.complete({ portal: '0xportal' });

    expect(await ledger.claim('deploy-portal', INPUTS, { force: true })).toBeDefined();
  });

  // The failure window this whole design exists to close: a task that died between its broadcast and its
  // completion must re-run, not read as done.
  it('re-runs a task left running by a dead run when forced, and refuses without force', async () => {
    const { ledger } = newLedger();
    const first = await ledger.claim('deploy-portal', INPUTS);
    expect(first).toBeDefined();

    await expect(ledger.claim('deploy-portal', INPUTS)).rejects.toThrow(/already claimed by run/);

    const forced = await ledger.claim('deploy-portal', INPUTS, { force: true });
    expect(forced).toBeDefined();
    expect(forced!.runId).not.toBe(first!.runId);
  });

  it('reports the dead run and its start time so an operator can go look at the chain', async () => {
    const { ledger } = newLedger();
    const claim = await ledger.claim('deploy-portal', INPUTS);

    await expect(ledger.claim('deploy-portal', INPUTS)).rejects.toThrow(claim!.runId);
  });

  it('fails a claim lost to a concurrent run rather than racing it', async () => {
    const { ledger, store } = newLedger();
    // Another runner wins between this run's read and its write.
    store.putVersionParamIfAbsent = () => Promise.resolve(false);

    await expect(ledger.claim('deploy-portal', INPUTS)).rejects.toThrow(/claimed by another run/);
  });
});

describe('Ledger outputs', () => {
  it('exposes a completed task outputs to its dependants', async () => {
    const { ledger } = newLedger();
    await (await ledger.claim('deploy-portal', INPUTS))!.complete({ portal: '0xportal' });

    expect(await ledger.outputs('deploy-portal')).toEqual({ portal: '0xportal' });
  });

  it('hides the outputs of a task still running', async () => {
    const { ledger } = newLedger();
    await ledger.claim('deploy-portal', INPUTS);

    expect(await ledger.outputs('deploy-portal')).toBeUndefined();
  });
});

describe('Ledger clear', () => {
  it('drops recorded tasks and reports which existed', async () => {
    const { ledger, store } = newLedger();
    await ledger.claim('deploy-portal', INPUTS);

    expect(await ledger.clear()).toEqual(['deploy-portal']);
    expect(store.params.size).toBe(0);
  });
});

describe('hashInputs', () => {
  it('ignores key order', () => {
    expect(hashInputs({ a: '1', b: '2' })).toBe(hashInputs({ b: '2', a: '1' }));
  });

  it('separates a changed value', () => {
    expect(hashInputs({ a: '1' })).not.toBe(hashInputs({ a: '2' }));
  });

  it('does not collide on concatenation-ambiguous inputs', () => {
    expect(hashInputs({ ab: 'c' })).not.toBe(hashInputs({ a: 'bc' }));
  });
});
