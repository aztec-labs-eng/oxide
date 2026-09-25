import { expect, test } from '@jest/globals';

import { Resources } from './resources.js';

const declaration = (id: string, dependencies: string[] = []) => ({
  id,
  kind: 'external' as const,
  operation: 'read' as const,
  dependencies,
  inputs: {},
});

test('independent reads run at the same time, up to the limit', async () => {
  const graph = new Resources();
  let running = 0;
  let peak = 0;
  for (let index = 0; index < 20; index++) {
    graph.add({
      declaration: declaration(`r-${String(index).padStart(2, '0')}`),
      observe: async () => {
        peak = Math.max(peak, ++running);
        await new Promise(resolve => setTimeout(resolve, 5));
        running--;
        return { state: index, complete: true, delta: {} };
      },
    });
  }
  const nodes = await graph.observe(4);
  expect(peak).toBe(4);
  expect(nodes.map(node => node.baseline.state)).toEqual([...Array(20).keys()]);
});

test('a resource is read only after its dependencies', async () => {
  const graph = new Resources();
  const finished: string[] = [];
  const read = (id: string, delay: number) => async () => {
    await new Promise(resolve => setTimeout(resolve, delay));
    finished.push(id);
    return { state: finished.slice(), complete: true, delta: {} };
  };
  graph.add({ declaration: declaration('a-slow'), observe: read('a-slow', 20) });
  graph.add({ declaration: declaration('b-fast'), observe: read('b-fast', 1) });
  graph.add({ declaration: declaration('c-child', ['a-slow']), observe: read('c-child', 1) });
  const nodes = await graph.observe();
  expect(nodes.map(node => node.resource.id)).toEqual(['a-slow', 'b-fast', 'c-child']);
  expect(finished).toEqual(['b-fast', 'a-slow', 'c-child']);
});

test('a failed read fails the observation', async () => {
  const graph = new Resources();
  graph.add({
    declaration: declaration('a-broken'),
    observe: () => Promise.reject(new Error('rpc down')),
  });
  graph.add({
    declaration: declaration('b-child', ['a-broken']),
    observe: () => ({ state: 1, complete: true, delta: {} }),
  });
  await expect(graph.observe()).rejects.toThrow('rpc down');
});
