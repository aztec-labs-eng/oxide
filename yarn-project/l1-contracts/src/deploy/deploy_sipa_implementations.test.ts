import { describe, expect, it, jest } from '@jest/globals';
import { type Abi, type Address, type PublicClient, type WalletClient, zeroAddress } from 'viem';

import { DepositSIPAAbi, RegistrationSIPAAbi, UpdateMetadataSIPAAbi } from '../artifacts.js';
import { SipaIntent } from '../sipa_factory.js';
import { REGISTRATION_SWEEP_FEE, deploySIPAImplementations } from './deploy_sipa_implementations.js';

const FACTORY = '0x1111111111111111111111111111111111111111';
const PORTAL = '0x2222222222222222222222222222222222222222';
const SECOND_PORTAL = '0x3333333333333333333333333333333333333333';
const NAME_REGISTRY = '0x4444444444444444444444444444444444444444';
const OTHER_REGISTRY = '0x5555555555555555555555555555555555555555';
const ARGS = { sipaFactory: FACTORY, portal: PORTAL, nameRegistry: NAME_REGISTRY } as const;

type Implementation = { intent: SipaIntent; portal?: Address; nameRegistry?: Address; fee?: bigint };

function fakeClients() {
  const contracts = new Map<Address, Implementation>();
  const tablePointers = new Map<SipaIntent, Address>();
  const registrationPointers = new Map<Address, Address>();
  const receipts = new Map<string, { status: string; contractAddress?: Address }>();
  let nextAddress = 1;
  const deployContract = jest.fn((request: { abi: Abi; args: readonly unknown[] }) => {
    const address = `0x${(nextAddress++).toString(16).padStart(40, '0')}` as Address;
    let implementation: Implementation;
    if (request.abi === DepositSIPAAbi) {
      implementation = { intent: SipaIntent.Deposit };
    } else if (request.abi === RegistrationSIPAAbi) {
      implementation = {
        intent: SipaIntent.Registration,
        portal: request.args[0] as Address,
        nameRegistry: request.args[1] as Address,
        fee: request.args[2] as bigint,
      };
    } else if (request.abi === UpdateMetadataSIPAAbi) {
      implementation = { intent: SipaIntent.UpdateMetadata, nameRegistry: request.args[0] as Address };
    } else {
      throw new Error('Unexpected deployment');
    }
    contracts.set(address, implementation);
    const hash = `deploy-${address}`;
    receipts.set(hash, { status: 'success', contractAddress: address });
    return Promise.resolve(hash);
  });
  const writeContract = jest.fn((request: { functionName: string; args: [Address] }) => {
    if (request.functionName !== 'bless') {
      throw new Error(`Unexpected write ${request.functionName}`);
    }
    const address = request.args[0];
    const implementation = contracts.get(address)!;
    if (implementation.intent === SipaIntent.Registration) {
      if (registrationPointers.has(implementation.portal!)) {
        throw new Error('SIPAFactory__PortalIntentAlreadyPointed');
      }
      registrationPointers.set(implementation.portal!, address);
    } else {
      if (tablePointers.has(implementation.intent)) {
        throw new Error('SIPAFactory__TableIntentAlreadyPointed');
      }
      tablePointers.set(implementation.intent, address);
    }
    const hash = `bless-${address}`;
    receipts.set(hash, { status: 'success' });
    return Promise.resolve(hash);
  });
  const readContract = jest.fn((request: { address: Address; functionName: string; args?: unknown[] }) => {
    switch (request.functionName) {
      case 'tableImplementationFor':
        return Promise.resolve(tablePointers.get(request.args![0] as SipaIntent) ?? zeroAddress);
      case 'implementationFor':
        return Promise.resolve(registrationPointers.get(request.args![0] as Address) ?? zeroAddress);
      case 'NAME_REGISTRY':
        return Promise.resolve(contracts.get(request.address)!.nameRegistry);
      case 'DEPOSIT_FEE':
        return Promise.resolve(contracts.get(request.address)!.fee);
      default:
        throw new Error(`Unexpected read ${request.functionName}`);
    }
  });
  return {
    wallet: { deployContract, writeContract } as unknown as WalletClient,
    publicClient: {
      readContract,
      waitForTransactionReceipt: ({ hash }: { hash: string }) => Promise.resolve(receipts.get(hash)),
    } as unknown as PublicClient,
    deployContract,
    writeContract,
  };
}

describe('deploySIPAImplementations', () => {
  it('reuses both table implementations when adding another portal to a factory', async () => {
    const { wallet, publicClient, deployContract, writeContract } = fakeClients();
    const first = await deploySIPAImplementations(wallet, publicClient, ARGS);
    const second = await deploySIPAImplementations(wallet, publicClient, { ...ARGS, portal: SECOND_PORTAL });

    expect(second.depositSIPAImplementation).toBe(first.depositSIPAImplementation);
    expect(second.updateMetadataSIPAImplementation).toBe(first.updateMetadataSIPAImplementation);
    expect(second.registrationSIPAImplementation).not.toBe(first.registrationSIPAImplementation);
    expect(deployContract).toHaveBeenCalledTimes(4);
    expect(writeContract).toHaveBeenCalledTimes(4);
    expect(deployContract.mock.calls[3][0].args).toEqual([SECOND_PORTAL, NAME_REGISTRY, REGISTRATION_SWEEP_FEE]);
  });

  it('reuses all implementations when deployment is repeated for the same portal', async () => {
    const { wallet, publicClient, deployContract, writeContract } = fakeClients();
    const first = await deploySIPAImplementations(wallet, publicClient, ARGS);
    await expect(deploySIPAImplementations(wallet, publicClient, ARGS)).resolves.toEqual(first);
    expect(deployContract).toHaveBeenCalledTimes(3);
    expect(writeContract).toHaveBeenCalledTimes(3);
  });

  it.each([PORTAL, SECOND_PORTAL] as const)(
    'rejects a different name registry before deploying for %s',
    async portal => {
      const { wallet, publicClient, deployContract, writeContract } = fakeClients();
      await deploySIPAImplementations(wallet, publicClient, ARGS);

      await expect(
        deploySIPAImplementations(wallet, publicClient, { ...ARGS, portal, nameRegistry: OTHER_REGISTRY }),
      ).rejects.toThrow(`uses NameRegistry ${NAME_REGISTRY}, not ${OTHER_REGISTRY}`);
      expect(deployContract).toHaveBeenCalledTimes(3);
      expect(writeContract).toHaveBeenCalledTimes(3);
    },
  );

  it('rejects a different registration fee before reusing an existing implementation', async () => {
    const { wallet, publicClient, deployContract, writeContract } = fakeClients();
    await deploySIPAImplementations(wallet, publicClient, ARGS);

    await expect(
      deploySIPAImplementations(wallet, publicClient, { ...ARGS, registrationFee: REGISTRATION_SWEEP_FEE + 1n }),
    ).rejects.toThrow(`uses fee ${REGISTRATION_SWEEP_FEE}, not ${REGISTRATION_SWEEP_FEE + 1n}`);
    expect(deployContract).toHaveBeenCalledTimes(3);
    expect(writeContract).toHaveBeenCalledTimes(3);
  });
});
