import { describe, expect, it } from '@jest/globals';

import { commandForRun, registrationPolicyOptions } from './env_cli.js';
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
    expect(commandForRun(funding, 'staging', 'v1', true, false)).toBe('oxide env fund --env staging --version v1');
  });

  it('forwards registration policy only to resolver:contracts', () => {
    const resolverContracts = ENV_GRAPH.find(n => n.id === 'resolver:contracts')!;
    const protocolContracts = ENV_GRAPH.find(n => n.id === 'protocol:root-contracts')!;
    const policy = { registrationMin: '1000000', registrationFee: '250000' };

    expect(commandForRun(resolverContracts, 'staging', 'v2', false, false, policy)).toBe(
      'oxide resolver contracts --env staging --registration-min 1000000 --registration-fee 250000',
    );
    expect(commandForRun(protocolContracts, 'staging', 'v2', false, false, policy)).not.toContain('--registration');
  });

  it('validates registration policy as uint256 base units', () => {
    expect(registrationPolicyOptions(['--registration-min', '0', '--registration-fee', '42'])).toEqual({
      registrationMin: '0',
      registrationFee: '42',
    });
    expect(() => registrationPolicyOptions(['--registration-min', '-1'])).toThrow(/uint256/);
    expect(() => registrationPolicyOptions(['--registration-fee', '1.5'])).toThrow(/uint256/);
    expect(() => registrationPolicyOptions(['--registration-fee', (1n << 256n).toString()])).toThrow(/uint256/);
  });
});
