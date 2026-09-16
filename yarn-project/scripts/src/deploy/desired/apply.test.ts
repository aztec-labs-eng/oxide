import { expect, test } from '@jest/globals';

import { applyResources } from './apply.js';
import { digest, savePlan } from './plan.js';
import { Resources } from './resources.js';

const identity = { environment: 'staging', desiredDigest: digest('spec'), implementationDigest: digest('code') };

test('a targeted apply retries a lost creation response without deploying twice or applying an unselected binding', async () => {
  const graph = new Resources();
  let exists = false;
  let owner = 'initial';
  let creates = 0;
  let binds = 0;
  graph.add({
    declaration: {
      id: 'pool',
      kind: 'l1-contract',
      operation: 'converge',
      dependencies: [],
      inputs: { initcode: 'immutable' },
    },
    observe: () => ({ state: exists, complete: exists, delta: {} }),
    apply: () => {
      exists = true;
      creates++;
      throw new Error('lost response');
    },
  });
  graph.add({
    declaration: {
      id: 'renounce',
      kind: 'l1-binding',
      operation: 'converge',
      dependencies: ['pool'],
      inputs: { owner: 'zero' },
    },
    observe: () => ({
      state: exists ? owner : null,
      complete: exists && owner === 'zero',
      delta: {},
      recoveryStates: ['initial'],
      recoveryAfter: ['pool'],
    }),
    apply: () => {
      owner = 'zero';
      binds++;
    },
  });
  const saved = savePlan({ ...identity, targets: ['pool'], nodes: await graph.observe() });
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('lost response');
  await applyResources(saved, graph, identity, () => {});
  expect({ creates, binds }).toEqual({ creates: 1, binds: 0 });
  owner = 'another';
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('changed outside');
});

test('a full apply recovers the constructor state and finishes the pending binding', async () => {
  const graph = new Resources();
  let state: string | null = null;
  let loseResponse = true;
  graph.add({
    declaration: { id: 'contract', kind: 'l1-contract', operation: 'converge', dependencies: [], inputs: {} },
    observe: () => ({ state: state !== null, complete: state !== null, delta: {} }),
    apply: () => {
      state = 'constructor';
      if (loseResponse) {
        loseResponse = false;
        throw new Error('lost response');
      }
    },
  });
  graph.add({
    declaration: { id: 'binding', kind: 'l1-binding', operation: 'converge', dependencies: ['contract'], inputs: {} },
    observe: () => ({
      state,
      complete: state === 'configured',
      delta: {},
      recoveryStates: ['constructor'],
      recoveryAfter: ['contract'],
    }),
    apply: () => {
      state = 'configured';
    },
  });
  const saved = savePlan({ ...identity, targets: [], nodes: await graph.observe() });
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('lost response');
  await applyResources(saved, graph, identity, () => {});
  expect(state).toBe('configured');
});

test('a newly blocked dependency prevents the first mutation', async () => {
  const graph = new Resources();
  let blocked = false;
  let writes = 0;
  graph.add({
    declaration: { id: 'external', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({
      state: 'same',
      complete: true,
      delta: {},
      ...(blocked ? { blocked: 'owner changed' } : {}),
    }),
  });
  graph.add({
    declaration: { id: 'write', kind: 'l1-binding', operation: 'converge', dependencies: ['external'], inputs: {} },
    observe: () => ({ state: false, complete: false, delta: {} }),
    apply: () => {
      writes++;
    },
  });
  const saved = savePlan({ ...identity, targets: [], nodes: await graph.observe() });
  blocked = true;
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('owner changed');
  expect(writes).toBe(0);
});

test('a transitive dependency that drifts during an earlier write blocks the next write', async () => {
  const graph = new Resources();
  let external = 'checked';
  let parent = false;
  let childWrites = 0;
  graph.add({
    declaration: { id: 'external', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({ state: external, complete: true, delta: {} }),
  });
  graph.add({
    declaration: { id: 'parent', kind: 'l1-contract', operation: 'converge', dependencies: ['external'], inputs: {} },
    observe: () => ({ state: parent, complete: parent, delta: {} }),
    apply: () => {
      parent = true;
      external = 'drifted';
    },
  });
  graph.add({
    declaration: { id: 'child', kind: 'l1-binding', operation: 'converge', dependencies: ['parent'], inputs: {} },
    observe: () => ({ state: false, complete: false, delta: {} }),
    apply: () => {
      childWrites++;
    },
  });
  const saved = savePlan({ ...identity, targets: [], nodes: await graph.observe() });
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('external changed outside');
  expect(childWrites).toBe(0);
});

test.each(['guard', 'constructor'] as const)(
  'refuses %s drift into a listed recovery state before writing',
  async reason => {
    const graph = new Resources();
    let guard = 'checked';
    let state = 'before';
    let constructed = reason === 'constructor';
    let writes = 0;
    graph.add({
      declaration: { id: 'contract', kind: 'l1-contract', operation: 'converge', dependencies: [], inputs: {} },
      observe: () => ({ state: constructed, complete: constructed, delta: {} }),
    });
    graph.add({
      declaration: { id: 'binding', kind: 'l1-binding', operation: 'converge', dependencies: ['contract'], inputs: {} },
      observe: () => ({
        state,
        complete: false,
        delta: {},
        applyGuard: guard,
        recoveryStates: ['constructor'],
        recoveryAfter: ['contract'],
      }),
      apply: () => {
        writes++;
      },
    });
    const saved = savePlan({ ...identity, targets: [], nodes: await graph.observe() });
    state = 'constructor';
    constructed = true;
    if (reason === 'guard') {
      guard = 'changed';
    }
    await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('changed outside');
    expect(writes).toBe(0);
  },
);
