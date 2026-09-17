import { describe, expect, it } from '@jest/globals';

import { validateAztecDeployment } from './resolve_aztec_deployment.js';

const NODE = {
  l1ChainId: '11155111',
  registry: '0xA0BFb1B494FB49041e5c6e8c2C1BE09cD171c6Ba',
  rollupVersion: '1821665230',
};
const STAGING = { deploymentEnv: 'staging', chainId: '11155111' };

describe('validateAztecDeployment', () => {
  it('returns the persisted shape when the node settles on the expected chain', () => {
    expect(validateAztecDeployment(NODE, STAGING)).toEqual({
      registry: NODE.registry,
      rollupVersion: NODE.rollupVersion,
    });
    expect(validateAztecDeployment(NODE, { ...STAGING, rollupVersionPin: '1821665230' })).toEqual({
      registry: NODE.registry,
      rollupVersion: NODE.rollupVersion,
    });
  });

  it('refuses a node on another L1 before the pin and registry checks', () => {
    expect(() => validateAztecDeployment({ ...NODE, l1ChainId: '1' }, STAGING)).toThrow(
      /Aztec node reports L1 chain id 1, but staging expects 11155111/,
    );
    expect(() => validateAztecDeployment({ ...NODE, l1ChainId: '1', registry: '' }, STAGING)).toThrow(/L1 chain id 1/);
  });

  it('keeps the rollup-version pin and the non-zero registry checks', () => {
    expect(() => validateAztecDeployment(NODE, { ...STAGING, rollupVersionPin: '7' })).toThrow(
      /rollupVersion=1821665230 ≠ pin 7/,
    );
    expect(() => validateAztecDeployment({ ...NODE, registry: `0x${'0'.repeat(40)}` }, STAGING)).toThrow(
      /zero\/empty registry/,
    );
  });
});
