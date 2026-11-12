import { describe, expect, it } from '@jest/globals';

import { assertRpcBindHost, selectRpcBindHosts } from './networking.js';

describe('local RPC listener boundaries', () => {
  it('keeps Docker Desktop RPCs on loopback', () => {
    expect(selectRpcBindHosts()).toEqual(['127.0.0.1']);
  });

  it('retains localhost access when adding the native Linux Docker bridge', () => {
    expect(selectRpcBindHosts('172.30.0.1')).toEqual(['127.0.0.1', '172.30.0.1']);
  });

  it.each(['', '0.0.0.0', '::', '8.8.8.8', '172.32.0.1'])('refuses unsafe bridge address %s', gateway => {
    expect(() => selectRpcBindHosts(gateway)).toThrow(/private.*bridge/);
  });

  it('checks local address ownership with a temporary listener', async () => {
    await expect(assertRpcBindHost('127.0.0.1')).resolves.toBeUndefined();
  });

  it('rejects a Docker gateway that is not assigned to this machine', async () => {
    await expect(assertRpcBindHost('192.0.2.1')).rejects.toThrow(/this machine/);
  });
});
