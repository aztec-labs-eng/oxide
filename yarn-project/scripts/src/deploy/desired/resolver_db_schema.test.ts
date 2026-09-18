import { type DesiredEnvironment, resolverDbSchema } from './spec.js';

const registry = '0xd27865e8b5f7d5e3c6a4b1c2d3e4f5a6b7c8d9e0';

function spec(overrides: Record<string, unknown>): DesiredEnvironment {
  return overrides as unknown as DesiredEnvironment;
}

describe('resolverDbSchema', () => {
  test('an isolated runtime generation owns one schema for the watcher and the gateway', () => {
    const isolated = spec({ runtimeGeneration: 'blue-2', contracts: { mode: 'mixed', generation: 'upgrade' } });
    expect(resolverDbSchema(isolated, registry)).toBe('oxide_runtime_blue_2');
  });

  test('a managed environment without runtime isolation keys the schema by its registry', () => {
    const managed = spec({ contracts: { mode: 'managed', generation: 'fresh' } });
    expect(resolverDbSchema(managed, registry)).toBe(`oxide_${registry.slice(2)}`);
  });

  test('an external environment uses the default schema', () => {
    expect(resolverDbSchema(spec({ contracts: { nameRegistry: { address: registry } } }), registry)).toBeUndefined();
  });
});
