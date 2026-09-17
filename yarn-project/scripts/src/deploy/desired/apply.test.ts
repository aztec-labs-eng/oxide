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

test.each([20, 40])('a depth-%i completed graph takes linear observations before one guarded write', async depth => {
  const graph = new Resources();
  const observations = new Map<string, number>();
  for (let index = 0; index < depth; index++) {
    const id = `ready-${index}`;
    graph.add({
      declaration: {
        id,
        kind: 'external',
        operation: 'read',
        dependencies: index ? [`ready-${index - 1}`, ...(index > 1 ? [`ready-${index - 2}`] : [])] : [],
        inputs: {},
      },
      observe: () => {
        observations.set(id, (observations.get(id) ?? 0) + 1);
        return { state: 'checked', complete: true, delta: {} };
      },
    });
  }
  let written = false;
  graph.add({
    declaration: {
      id: 'write',
      kind: 'l1-binding',
      operation: 'converge',
      dependencies: [`ready-${depth - 1}`],
      inputs: {},
    },
    observe: () => {
      observations.set('write', (observations.get('write') ?? 0) + 1);
      return { state: written, complete: written, delta: {} };
    },
    apply: () => {
      written = true;
    },
  });
  const saved = savePlan({ ...identity, targets: ['write'], nodes: await graph.observe() });
  observations.clear();
  await applyResources(saved, graph, identity, () => {});
  expect(written).toBe(true);
  expect([...observations.values()].reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(2 * (depth + 1) + 1);
  for (let index = 0; index < depth; index++) {
    expect(observations.get(`ready-${index}`)).toBe(2);
  }

  const complete = savePlan({ ...identity, targets: ['write'], nodes: await graph.observe() });
  observations.clear();
  await applyResources(complete, graph, identity, () => {});
  expect([...observations.values()].every(count => count === 1)).toBe(true);
});

test('the first write refreshes a dependency that changed after the initial observation', async () => {
  const graph = new Resources();
  let state = 'checked';
  let drift = false;
  let writes = 0;
  graph.add({
    declaration: { id: 'external', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({ state, complete: true, delta: {} }),
  });
  graph.add({
    declaration: { id: 'write', kind: 'l1-binding', operation: 'converge', dependencies: ['external'], inputs: {} },
    observe: () => {
      if (drift) {
        state = 'changed';
      }
      return { state: false, complete: false, delta: {} };
    },
    apply: () => {
      writes++;
    },
  });
  const saved = savePlan({ ...identity, targets: ['write'], nodes: await graph.observe() });
  drift = true;
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('external changed outside');
  expect(writes).toBe(0);
});

test('a write invalidates observations even for a later already-complete target', async () => {
  const graph = new Resources();
  let state = 'checked';
  let written = false;
  graph.add({
    declaration: { id: 'a-external', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({ state, complete: true, delta: {} }),
  });
  graph.add({
    declaration: { id: 'b-write', kind: 'l1-binding', operation: 'converge', dependencies: [], inputs: {} },
    observe: () => ({ state: written, complete: written, delta: {} }),
    apply: () => {
      written = true;
      state = 'changed';
    },
  });
  graph.add({
    declaration: {
      id: 'c-complete',
      kind: 'l1-binding',
      operation: 'converge',
      dependencies: ['a-external'],
      inputs: {},
    },
    observe: () => ({ state: 'done', complete: true, delta: {} }),
  });
  const saved = savePlan({ ...identity, targets: [], nodes: await graph.observe() });
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('a-external changed outside');
  expect(written).toBe(true);
});

test('the write guard is refreshed after the dependency checks', async () => {
  const graph = new Resources();
  let reads = 0;
  let guard = 'checked';
  let writes = 0;
  graph.add({
    declaration: { id: 'external', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => {
      reads++;
      if (reads === 3) {
        guard = 'changed';
      }
      return { state: 'same', complete: true, delta: {} };
    },
  });
  graph.add({
    declaration: { id: 'write', kind: 'l1-binding', operation: 'converge', dependencies: ['external'], inputs: {} },
    observe: () => ({ state: 'pending', complete: false, applyGuard: guard, delta: {} }),
    apply: () => {
      writes++;
    },
  });
  const saved = savePlan({ ...identity, targets: ['write'], nodes: await graph.observe() });
  await expect(applyResources(saved, graph, identity, () => {})).rejects.toThrow('write changed outside');
  expect(writes).toBe(0);
});
