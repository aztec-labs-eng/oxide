import { describe, expect, it } from '@jest/globals';

import { tupleDependencies } from './resolve.js';

describe('tupleDependencies', () => {
  const external = {
    nameRegistry: 'environment/contracts/nameRegistry',
    token: 'external/token',
    priceFeed: 'external/priceFeed',
    certManager: 'external/certManager',
    nitroValidator: 'external/nitroValidator',
    sipaFactory: 'environment/contracts/sipaFactory',
  };
  const environmentBindings = ['environment/bindings/registrationController', 'environment/bindings/resolver'];
  const rollupId = 'external/rollup/1';
  const dependencies = tupleDependencies({ external, environmentBindings, rollupId });

  it('orders both NameRegistry implementations after the registry and its bindings', () => {
    expect(dependencies.updateMetadataSIPAImplementation).toEqual([external.nameRegistry, ...environmentBindings]);
    expect(dependencies.updateMetadataSIPAImplementation).toEqual(dependencies.registrationSIPAImplementation);
  });

  it('keeps the other nodes on their constructor inputs', () => {
    expect(dependencies.portal).toEqual([rollupId, external.token, external.certManager, external.nitroValidator]);
    expect(dependencies.fpcFunder).toEqual([rollupId, external.token, external.priceFeed]);
    expect(dependencies.depositSubsidy).toEqual([external.priceFeed, external.sipaFactory]);
    expect(dependencies.withdrawalSubsidy).toEqual([external.priceFeed]);
    expect(dependencies.depositSIPAImplementation).toEqual([]);
  });
});
