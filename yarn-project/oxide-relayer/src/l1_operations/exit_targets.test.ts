import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it, jest } from '@jest/globals';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
} from 'viem';

import { ExitPortals, ExitTargets } from './exit_targets.js';

const portal = EthAddress.random();

function exitTargets(read: () => Promise<string>) {
  const readContract = jest.fn(read);
  return { targets: new ExitTargets(new ExitPortals({ readContract } as any), portal), readContract };
}

const executionError = (cause: Error) =>
  new ContractFunctionExecutionError(cause as any, { abi: [], functionName: 'PORTAL' });

describe('ExitTargets and ExitPortals', () => {
  it('accepts the portal without a read', async () => {
    const { targets, readContract } = exitTargets(() => Promise.reject(new Error('no read')));
    await expect(targets.settlesExits(portal)).resolves.toBe(true);
    expect(readContract).not.toHaveBeenCalled();
  });

  it('accepts a contract that names the portal, and reads it once', async () => {
    const { targets, readContract } = exitTargets(() => Promise.resolve(portal.toString()));
    const forwarder = EthAddress.random();
    await expect(targets.settlesExits(forwarder)).resolves.toBe(true);
    await expect(targets.settlesExits(forwarder)).resolves.toBe(true);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it('reads the portal that a contract names, and keeps it', async () => {
    const other = EthAddress.random();
    const readContract = jest.fn(() => Promise.resolve(other.toString()));
    const portals = new ExitPortals({ readContract } as any);
    const forwarder = EthAddress.random();
    expect((await portals.forwardedPortal(forwarder))?.equals(other)).toBe(true);
    expect((await portals.forwardedPortal(forwarder))?.equals(other)).toBe(true);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it('rejects a contract that names another portal', async () => {
    const { targets } = exitTargets(() => Promise.resolve(EthAddress.random().toString()));
    await expect(targets.settlesExits(EthAddress.random())).resolves.toBe(false);
  });

  it('rejects a target without PORTAL()', async () => {
    for (const cause of [
      new ContractFunctionZeroDataError({ functionName: 'PORTAL' }),
      new ContractFunctionRevertedError({ abi: [], functionName: 'PORTAL' }),
    ]) {
      const { targets } = exitTargets(() => Promise.reject(executionError(cause)));
      await expect(targets.settlesExits(EthAddress.random())).resolves.toBe(false);
    }
  });

  it('throws when the read fails for another reason, so the caller tries again', async () => {
    const { targets } = exitTargets(() => Promise.reject(new HttpRequestError({ url: 'http://l1' })));
    await expect(targets.settlesExits(EthAddress.random())).rejects.toThrow(HttpRequestError);
  });
});
