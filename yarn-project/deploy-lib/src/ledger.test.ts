import { describe, expect, it } from '@jest/globals';

import {
  Ledger,
  type LedgerStore,
  PROTOCOL_LEDGER_TASKS,
  type ProtocolLedgerTask,
  RESOLVER_LEDGER_TASKS,
  type ResolverLedgerTask,
  hashInputs,
} from './ledger.js';

class FakeStore implements LedgerStore {
  readonly params = new Map<string, string>();

  getParam(task: string): Promise<string | undefined> {
    return Promise.resolve(this.params.get(task));
  }
  putParam(task: string, value: string): Promise<void> {
    this.params.set(task, value);
    return Promise.resolve();
  }
  putParamIf(task: string, value: string, expectedPriorRunId: string | undefined): Promise<boolean> {
    const current = this.params.get(task);
    const currentRunId = current ? (JSON.parse(current) as { runId?: string }).runId : undefined;
    const matches = expectedPriorRunId === undefined ? current === undefined : currentRunId === expectedPriorRunId;
    if (matches) {
      this.params.set(task, value);
    }
    return Promise.resolve(matches);
  }
  deleteParam(task: string): Promise<boolean> {
    return Promise.resolve(this.params.delete(task));
  }
}

const INPUTS = { chainId: '11155111', token: '0xtoken' };

function newLedger(): { ledger: Ledger<ProtocolLedgerTask>; store: FakeStore } {
  const store = new FakeStore();
  return { ledger: new Ledger(store, PROTOCOL_LEDGER_TASKS), store };
}

describe('Ledger claim', () => {
  it('claims an unrecorded task and marks it running before any work', async () => {
    const { ledger, store } = newLedger();
    const claim = await ledger.claim('deploy-portal', INPUTS);

    expect(claim).toBeDefined();
    const entry = JSON.parse(store.params.get('deploy-portal')!);
    expect(entry.status).toBe('running');
    expect(entry.outputs).toBeUndefined();
    expect(entry.runId).toBe(claim!.runId);
  });

  it('records outputs and the completion only when complete is called', async () => {
    const { ledger, store } = newLedger();
    const claim = await ledger.claim('deploy-portal', INPUTS);
    await claim!.complete({ portal: '0xportal' });

    const entry = JSON.parse(store.params.get('deploy-portal')!);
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

  it('re-runs a task left running by a dead run when forced, and refuses without force', async () => {
    const { ledger } = newLedger();
    const first = await ledger.claim('deploy-portal', INPUTS);
    expect(first).toBeDefined();

    await expect(ledger.claim('deploy-portal', INPUTS)).rejects.toThrow(first!.runId);

    const forced = await ledger.claim('deploy-portal', INPUTS, { force: true });
    expect(forced).toBeDefined();
    expect(forced!.runId).not.toBe(first!.runId);
  });

  it('fails a claim lost to a concurrent run rather than racing it', async () => {
    const { ledger, store } = newLedger();
    store.putParamIf = () => Promise.resolve(false);

    await expect(ledger.claim('deploy-portal', INPUTS)).rejects.toThrow(/claimed by another run/);
  });
});

describe('Ledger claim races', () => {
  it('lets exactly one of two concurrent first claims through', async () => {
    const { ledger } = newLedger();

    const results = await Promise.allSettled([
      ledger.claim('deploy-portal', INPUTS),
      ledger.claim('deploy-portal', INPUTS),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const losses = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(losses).toHaveLength(1);
    expect((losses[0].reason as Error).message).toMatch(/claimed by another run/);
  });

  it('lets exactly one of two concurrent forced re-claims take a dead run', async () => {
    const { ledger } = newLedger();
    await ledger.claim('deploy-portal', INPUTS);

    const results = await Promise.allSettled([
      ledger.claim('deploy-portal', INPUTS, { force: true }),
      ledger.claim('deploy-portal', INPUTS, { force: true }),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const losses = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(losses).toHaveLength(1);
    expect((losses[0].reason as Error).message).toMatch(/claimed by another run/);
  });

  it('refuses to record outputs for a claim that was force-taken mid-run', async () => {
    const { ledger } = newLedger();
    const dead = await ledger.claim('deploy-portal', INPUTS);
    await ledger.claim('deploy-portal', INPUTS, { force: true });

    await expect(dead!.complete({ portal: '0xportal' })).rejects.toThrow(/taken over/);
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

describe('Ledger scopes', () => {
  it('keeps the two task sets disjoint, so no record has two homes', () => {
    const both = PROTOCOL_LEDGER_TASKS.filter(t => (RESOLVER_LEDGER_TASKS as readonly string[]).includes(t));
    expect(both).toEqual([]);
  });

  it('clears only the tasks its own store holds', async () => {
    const { ledger, store } = newLedger();
    await ledger.claim('deploy-portal', INPUTS);
    store.params.set('deploy-sipa-broadcaster', "not this ledger's to clear");

    expect(await ledger.clear()).toEqual(['deploy-portal']);
    expect(store.params.has('deploy-sipa-broadcaster')).toBe(true);
  });

  it('gives the resolver ledger its own single task', async () => {
    const ledger = new Ledger<ResolverLedgerTask>(new FakeStore(), RESOLVER_LEDGER_TASKS);
    await (await ledger.claim('deploy-sipa-broadcaster', { rollupVersion: '4' }))!.complete({ address: '0xb' });

    expect(await ledger.outputs('deploy-sipa-broadcaster')).toEqual({ address: '0xb' });
    expect(await ledger.clear()).toEqual(['deploy-sipa-broadcaster']);
  });
});
