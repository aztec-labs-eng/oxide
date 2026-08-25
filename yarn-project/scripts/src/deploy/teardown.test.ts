import { describe, expect, it } from '@jest/globals';

import { assertVersionMayBeTornDown } from './teardown.js';

describe('version teardown safety', () => {
  it('allows a version that the resolver is not following', () => {
    expect(() => assertVersionMayBeTornDown(undefined, 'v4', false)).not.toThrow();
    expect(() => assertVersionMayBeTornDown('v5', 'v4', false)).not.toThrow();
  });

  it('refuses the active version before changing anything', () => {
    expect(() => assertVersionMayBeTornDown('v4', 'v4', false)).toThrow(/active version.*Cut over/);
  });

  it('allows env destroy to retire the active last version through its quiesce path', () => {
    expect(() => assertVersionMayBeTornDown('v4', 'v4', true)).not.toThrow();
  });
});
