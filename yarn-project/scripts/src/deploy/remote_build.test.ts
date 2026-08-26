import { describe, expect, it } from '@jest/globals';

import { selectRemoteImages } from './remote_build.js';

describe('remote build image selection', () => {
  it('builds the full image set when no selector is supplied', () => {
    expect(selectRemoteImages(['--remote', '--env', 'staging'])).toBeUndefined();
  });

  it('supports a source-only image build without implicitly selecting tee-base', () => {
    expect(selectRemoteImages(['--only', 'tee-registrar'])).toEqual(['tee-registrar']);
  });

  it('supports explicit multi-image and tee-base selection', () => {
    expect(selectRemoteImages(['--only', 'tee-base,tee-router,tee-registrar'])).toEqual([
      'tee-base',
      'tee-router',
      'tee-registrar',
    ]);
  });

  it('rejects unknown images before a builder is allocated', () => {
    expect(() => selectRemoteImages(['--only', 'tee-registrar,unknown'])).toThrow(/unknown image.*unknown/);
  });
});
