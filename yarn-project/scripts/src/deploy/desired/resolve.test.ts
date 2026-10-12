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
  const teeRegistryId = 'l1/tee-registry/0x1';
  const tokenId = 'external/tokens/0x2';
  const l2TokenId = 'labels/v1/tokens/dai/l2/token';
  const dependencies = tupleDependencies({
    external,
    environmentBindings,
    rollupId,
    teeRegistryId,
    tokenId,
    l2TokenId,
  });

  it('orders both NameRegistry implementations after the registry and its bindings', () => {
    expect(dependencies.updateMetadataSIPAImplementation).toEqual([external.nameRegistry, ...environmentBindings]);
    expect(dependencies.updateMetadataSIPAImplementation).toEqual(dependencies.registrationSIPAImplementation);
  });

  it('orders the portal factory after its TeeRegistry', () => {
    expect(dependencies.portalFactory).toContain(teeRegistryId);
  });

  it('orders the portal after its TeeRegistry', () => {
    expect(dependencies.portal).toContain(teeRegistryId);
  });

  it('orders the portal after the published and locked L2 token', () => {
    expect(dependencies.portal).toContain(l2TokenId);
  });

  it('orders the portal after its own token and the FPC funder after the environment token', () => {
    expect(dependencies.portal).toContain(tokenId);
    expect(dependencies.portal).not.toContain(external.token);
    expect(dependencies.fpcFunder).toContain(external.token);
    expect(dependencies.fpcFunder).not.toContain(tokenId);
  });
});
