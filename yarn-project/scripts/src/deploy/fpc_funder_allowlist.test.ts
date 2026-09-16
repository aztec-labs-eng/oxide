import { describe, expect, it, jest } from '@jest/globals';
import type { Address, PublicClient, WalletClient } from 'viem';

import {
  addBeneficiaryCall,
  allowlistFunder,
  assertFunderAllowlisted,
  readFunderAllowlist,
} from './fpc_funder_allowlist.js';

const NAME_REGISTRY = '0x468424dae502355ea0b7555b009562e51703ddc4' as Address;
const CONTROLLER = '0xc32fd88cbd0f3908ba4756686707d5dedbd791c5' as Address;
const FUNDER = '0xddf9b46c9f6337bf6e19c3f8eea8e07b1b74d68a' as Address;
const HOT_OWNER = '0x078987244486ff338f74db48530afbd3aba60fd5' as Address;
const EXTERNAL_OWNER = '0x768001056e4d89fd45bf74df3d91809f9beb1ee1' as Address;

function fakePublicClient(
  chain: { domainOwner: Address; allowlisted: boolean; hotBalance?: bigint },
  receipt: 'success' | 'reverted' = 'success',
) {
  const readContract = jest.fn((request: { functionName: string }) => {
    switch (request.functionName) {
      case 'registrationController':
        return Promise.resolve(CONTROLLER);
      case 'domainOwner':
        return Promise.resolve(chain.domainOwner);
      case 'isBeneficiary':
        return Promise.resolve(chain.allowlisted);
      default:
        return Promise.reject(new Error(`unexpected read ${request.functionName}`));
    }
  });
  const waitForTransactionReceipt = jest.fn(() => Promise.resolve({ status: receipt, blockNumber: 7n }));
  const getBlockNumber = jest.fn(() => Promise.resolve(7n));
  const getBalance = jest.fn(() => Promise.resolve(chain.hotBalance ?? 10n ** 18n));
  return {
    publicClient: { readContract, waitForTransactionReceipt, getBlockNumber, getBalance } as unknown as PublicClient,
    readContract,
  };
}

function fakeSigner(address: Address) {
  const writeContract = jest.fn((_request: unknown) => Promise.resolve('0xhash'));
  const hotDomainOwner = jest.fn(() =>
    Promise.resolve({ address, walletClient: { writeContract } as unknown as WalletClient }),
  );
  return { hotDomainOwner, writeContract };
}

function collect() {
  const lines: string[] = [];
  return { lines, log: (line: string) => lines.push(line) };
}

describe('readFunderAllowlist', () => {
  it('reads the controller the NameRegistry blesses, its domain owner, and the funder flag', async () => {
    const { publicClient, readContract } = fakePublicClient({ domainOwner: HOT_OWNER, allowlisted: true });
    await expect(readFunderAllowlist(publicClient, NAME_REGISTRY, FUNDER)).resolves.toEqual({
      controller: CONTROLLER,
      domainOwner: HOT_OWNER,
      allowlisted: true,
    });
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: CONTROLLER, functionName: 'isBeneficiary', args: [FUNDER] }),
    );
  });
});

describe('addBeneficiaryCall', () => {
  it('names the controller, the call and the signer', () => {
    const text = addBeneficiaryCall({ controller: CONTROLLER, fpcFunder: FUNDER, domainOwner: EXTERNAL_OWNER });
    expect(text).toContain(CONTROLLER);
    expect(text).toContain(`addBeneficiary(address)' ${FUNDER}`);
    expect(text).toContain(EXTERNAL_OWNER);
  });
});

describe('allowlistFunder', () => {
  it('does nothing when the funder is already a beneficiary', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: HOT_OWNER, allowlisted: true });
    const signer = fakeSigner(HOT_OWNER);
    const out = collect();
    const outcome = await allowlistFunder({
      publicClient,
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      hotDomainOwner: signer.hotDomainOwner,
      log: out.log,
    });
    expect(outcome).toBe('allowlisted');
    expect(signer.hotDomainOwner).not.toHaveBeenCalled();
    expect(out.lines.join('\n')).toContain(FUNDER);
  });

  it('sends addBeneficiary when the hot key holds domainOwner', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: HOT_OWNER, allowlisted: false });
    const signer = fakeSigner(HOT_OWNER);
    const out = collect();
    const outcome = await allowlistFunder({
      publicClient,
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      hotDomainOwner: signer.hotDomainOwner,
      log: out.log,
    });
    expect(outcome).toBe('added');
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: CONTROLLER, functionName: 'addBeneficiary', args: [FUNDER] }),
    );
  });

  it('prints the call when an external key holds domainOwner', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: EXTERNAL_OWNER, allowlisted: false });
    const signer = fakeSigner(HOT_OWNER);
    const out = collect();
    const outcome = await allowlistFunder({
      publicClient,
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      hotDomainOwner: signer.hotDomainOwner,
      log: out.log,
    });
    expect(outcome).toBe('printed');
    expect(signer.writeContract).not.toHaveBeenCalled();
    const text = out.lines.join('\n');
    expect(text).toContain(CONTROLLER);
    expect(text).toContain(`addBeneficiary(address)' ${FUNDER}`);
    expect(text).toContain(EXTERNAL_OWNER);
  });

  it('prints the call when the hot key holds domainOwner but no gas', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: HOT_OWNER, allowlisted: false, hotBalance: 0n });
    const signer = fakeSigner(HOT_OWNER);
    const out = collect();
    const outcome = await allowlistFunder({
      publicClient,
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      hotDomainOwner: signer.hotDomainOwner,
      log: out.log,
    });
    expect(outcome).toBe('printed');
    expect(signer.writeContract).not.toHaveBeenCalled();
    const text = out.lines.join('\n');
    expect(text).toContain('no gas');
    expect(text).toContain(`addBeneficiary(address)' ${FUNDER}`);
  });

  it('never throws: a failed read prints the error and what to run', async () => {
    const readContract = jest.fn(() => Promise.reject(new Error('rpc down')));
    const publicClient = { readContract } as unknown as PublicClient;
    const signer = fakeSigner(HOT_OWNER);
    const out = collect();
    const outcome = await allowlistFunder({
      publicClient,
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      hotDomainOwner: signer.hotDomainOwner,
      log: out.log,
    });
    expect(outcome).toBe('failed');
    const text = out.lines.join('\n');
    expect(text).toContain('rpc down');
    expect(text).toContain(NAME_REGISTRY);
    expect(text).toContain(FUNDER);
  });

  it('never throws: a reverted send prints the error and the call', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: HOT_OWNER, allowlisted: false }, 'reverted');
    const signer = fakeSigner(HOT_OWNER);
    const out = collect();
    const outcome = await allowlistFunder({
      publicClient,
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      hotDomainOwner: signer.hotDomainOwner,
      log: out.log,
    });
    expect(outcome).toBe('failed');
    const text = out.lines.join('\n');
    expect(text).toContain('reverted in block 7');
    expect(text).toContain(`addBeneficiary(address)' ${FUNDER}`);
    expect(text).toContain(HOT_OWNER);
  });
});

describe('assertFunderAllowlisted', () => {
  it('passes when the funder is a beneficiary and returns the controller it checked', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: EXTERNAL_OWNER, allowlisted: true });
    await expect(
      assertFunderAllowlisted(publicClient, { nameRegistry: NAME_REGISTRY, fpcFunder: FUNDER, version: 'v2' }),
    ).resolves.toEqual({ controller: CONTROLLER, domainOwner: EXTERNAL_OWNER, allowlisted: true });
  });

  it('fails closed naming the controller, the call and the signer', async () => {
    const { publicClient } = fakePublicClient({ domainOwner: EXTERNAL_OWNER, allowlisted: false });
    const failure = assertFunderAllowlisted(publicClient, {
      nameRegistry: NAME_REGISTRY,
      fpcFunder: FUNDER,
      version: 'v2',
    });
    await expect(failure).rejects.toThrow(CONTROLLER);
    await expect(failure).rejects.toThrow(`addBeneficiary(address)' ${FUNDER}`);
    await expect(failure).rejects.toThrow(EXTERNAL_OWNER);
    await expect(failure).rejects.toThrow('v2');
  });
});
