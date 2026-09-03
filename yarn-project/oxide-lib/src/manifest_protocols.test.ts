import { describe, expect, it } from '@jest/globals';

import { RELAYER_PROTOCOL, RESOLVER_PROTOCOL, protocolMajor } from './manifest_protocols.js';

describe('manifest protocols', () => {
  it('reads the major of a semver and refuses anything else', () => {
    expect(protocolMajor('1.0.0')).toBe(1);
    expect(protocolMajor('2.3.1')).toBe(2);
    expect(() => protocolMajor('x')).toThrow(/not a semver/);
    expect(() => protocolMajor('1.0')).toThrow(/not a semver/);
  });

  it('pins both constants as semver', () => {
    expect(protocolMajor(RELAYER_PROTOCOL)).toBe(1);
    expect(protocolMajor(RESOLVER_PROTOCOL)).toBe(1);
  });
});
