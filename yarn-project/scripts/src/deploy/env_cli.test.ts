import { describe, expect, it } from '@jest/globals';

import { commandForRun } from './env_cli.js';
import { ENV_GRAPH } from './env_graph.js';

describe('environment coordinator child commands', () => {
  it('forwards --fund-to-target only to env:fund', () => {
    const funding = ENV_GRAPH.find(n => n.id === 'env:fund')!;
    const contracts = ENV_GRAPH.find(n => n.id === 'protocol:root-contracts')!;

    expect(commandForRun(funding, 'staging', 'v1', true, true)).toBe(
      'oxide env fund --env staging --version v1 --fund-to-target',
    );
    expect(commandForRun(contracts, 'staging', 'v1', true, true)).not.toContain('--fund-to-target');
  });

  it('leaves normal funding behavior unchanged when the option is absent', () => {
    const funding = ENV_GRAPH.find(n => n.id === 'env:fund')!;
    expect(commandForRun(funding, 'staging', 'v1', true, false)).toBe(
      'oxide env fund --env staging --version v1',
    );
  });
});
