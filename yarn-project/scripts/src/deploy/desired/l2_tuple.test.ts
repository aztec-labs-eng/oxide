import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
  type L2Inputs,
  type L2Node,
  type L2Portal,
  type L2Tuple,
  applyL2Tuple,
  l2Salt,
  predictL2Tuple,
  readL2Tuple,
  recordInstance,
} from './l2_tuple.js';

const inputs: L2Inputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '31337',
  registry: '0x1111111111111111111111111111111111111111',
  rollupVersion: '1',
  portal: '0x2222222222222222222222222222222222222222',
  name: 'Test token',
  symbol: 'TEST',
  decimals: 18,
};
const wallet = {} as Wallet;
const sender = { wallet, address: AztecAddress.fromFieldUnsafe(new Fr(123)) };
const originalTokenDeploy = OxideTokenContract.deploy;
const originalBroadcasterDeploy = BroadcasterContract.deploy;

afterEach(() => {
  jest.restoreAllMocks();
});

async function fixture(tuple?: L2Tuple) {
  tuple ??= await predictL2Tuple(inputs);
  const live = new Map<string, ContractInstanceWithAddress>();
  let storage = Fr.ZERO;
  let storageHash = Fr.ZERO;
  let bound = AztecAddress.ZERO;
  const sends = { token: 0, broadcaster: 0, portal: 0 };
  let fail: 'token' | 'portal' | 'broadcaster' | undefined;
  const node: L2Node = {
    getContract: address => Promise.resolve(live.get(address.toString())),
    getPublicStorageAt: (_block, _address, slot) =>
      Promise.resolve(slot.equals(OxideTokenContract.storage.portal_address.slot) ? storage : storageHash),
  };
  const portal: L2Portal = {
    isInitialized: () => Promise.resolve(!bound.isZero()),
    getL2Portal: () => Promise.resolve(bound),
    initialize: field => {
      bound = AztecAddress.fromFieldUnsafe(field);
      sends.portal++;
      if (fail === 'portal') {
        throw new Error('lost portal response');
      }
      return Promise.resolve({ txHash: '0x01', receipt: { status: 'success' } } as never);
    },
  };
  jest.spyOn(OxideTokenContract, 'deploy').mockImplementation((...args) => {
    const method = originalTokenDeploy(...args);
    jest.spyOn(method, 'send').mockImplementation(async options => {
      sends.token++;
      const instance = await method.getInstance();
      expect(options?.skipInstancePublication).toBe(live.has(instance.address.toString()));
      live.set(instance.address.toString(), instance);
      storage = EthAddress.fromString(tuple.inputs.portal).toField();
      storageHash = await poseidon2Hash([storage]);
      if (fail === 'token') {
        throw new Error('lost token response');
      }
      return { contract: { address: instance.address }, instance } as never;
    });
    return method;
  });
  jest.spyOn(BroadcasterContract, 'deploy').mockImplementation((...args) => {
    const method = originalBroadcasterDeploy(...args);
    jest.spyOn(method, 'send').mockImplementation(async () => {
      sends.broadcaster++;
      const instance = await method.getInstance();
      live.set(instance.address.toString(), instance);
      if (fail === 'broadcaster') {
        throw new Error('lost broadcaster response');
      }
      return { contract: { address: instance.address }, instance } as never;
    });
    return method;
  });
  return {
    tuple,
    node,
    portal,
    live,
    sends,
    setStorage: async (value: Fr) => {
      storage = value;
      storageHash = await poseidon2Hash([value]);
    },
    setBound: (value: AztecAddress) => {
      bound = value;
    },
    setFailure: (value: typeof fail) => {
      fail = value;
    },
    apply: () => applyL2Tuple(node, portal, tuple, sender),
  };
}

describe('L2 identities and recovery', () => {
  test('the generated deployment methods predict the same full instances before a wallet or sender exists', async () => {
    const predicted = await predictL2Tuple(inputs);
    const token = originalTokenDeploy(
      wallet,
      EthAddress.fromString(inputs.portal),
      inputs.name,
      inputs.symbol,
      inputs.decimals,
      {
        salt: l2Salt(inputs, 'token'),
        universalDeploy: true,
        publicKeys: PublicKeys.default(),
        immutablesHash: Fr.ZERO,
      },
    );
    const broadcaster = originalBroadcasterDeploy(wallet, {
      salt: l2Salt(inputs, 'broadcaster'),
      universalDeploy: true,
      publicKeys: PublicKeys.default(),
      immutablesHash: Fr.ZERO,
    });
    expect(recordInstance(await token.getInstance())).toEqual(predicted.token.instance);
    expect(recordInstance(await broadcaster.getInstance())).toEqual(predicted.broadcaster.instance);
    expect(Buffer.byteLength(JSON.stringify(predicted))).toBeLessThan(4096);
  });

  test('a new label changes the token and reuses the broadcaster; another env changes both', async () => {
    const one = await predictL2Tuple(inputs);
    const two = await predictL2Tuple({ ...inputs, version: 'v11' });
    const other = await predictL2Tuple({ ...inputs, deploymentEnv: 'dev' });
    expect(two.token.instance.address).not.toBe(one.token.instance.address);
    expect(two.broadcaster.instance).toEqual(one.broadcaster.instance);
    expect(other.token.instance.address).not.toBe(one.token.instance.address);
    expect(other.broadcaster.instance.address).not.toBe(one.broadcaster.instance.address);
  });

  test.each(['portal', 'name', 'symbol', 'decimals'] as const)(
    'changing %s changes only the token identity',
    async key => {
      const one = await predictL2Tuple(inputs);
      const value = key === 'decimals' ? 6 : key === 'portal' ? inputs.registry : 'different';
      const two = await predictL2Tuple({ ...inputs, [key]: value });
      expect(two.token.instance.address).not.toBe(one.token.instance.address);
      expect(two.broadcaster.instance).toEqual(one.broadcaster.instance);
    },
  );

  test('a completed tuple needs no transaction on retry', async () => {
    const f = await fixture();
    await expect(f.apply()).resolves.toEqual({
      tokenPublished: true,
      tokenInitialized: true,
      portalInitialized: true,
      broadcasterPublished: true,
    });
    await f.apply();
    expect(f.sends).toEqual({ token: 1, portal: 1, broadcaster: 1 });
  });

  test.each(['token', 'portal', 'broadcaster'] as const)(
    'a lost %s response recovers from chain state',
    async boundary => {
      const f = await fixture();
      f.setFailure(boundary);
      await expect(f.apply()).rejects.toThrow(`lost ${boundary} response`);
      f.setFailure(undefined);
      await f.apply();
      expect(f.sends).toEqual({ token: 1, portal: 1, broadcaster: 1 });
    },
  );

  test('a published token still needs its initializer', async () => {
    const f = await fixture();
    const instance = await originalTokenDeploy(
      wallet,
      EthAddress.fromString(inputs.portal),
      inputs.name,
      inputs.symbol,
      inputs.decimals,
      { salt: l2Salt(inputs, 'token'), universalDeploy: true },
    ).getInstance();
    f.live.set(instance.address.toString(), instance);
    expect((await readL2Tuple(f.node, f.portal, f.tuple)).tokenInitialized).toBe(false);
    await f.apply();
    expect(f.sends).toEqual({ token: 1, portal: 1, broadcaster: 1 });
  });

  test('a conflicting portal binding prevents every transaction', async () => {
    const f = await fixture();
    f.setBound(AztecAddress.fromFieldUnsafe(new Fr(55)));
    await expect(f.apply()).rejects.toThrow('different L2 token');
    expect(f.sends).toEqual({ token: 0, portal: 0, broadcaster: 0 });
  });

  test('a conflicting token binding prevents every transaction', async () => {
    const f = await fixture();
    await f.setStorage(new Fr(44));
    await expect(f.apply()).rejects.toThrow('portal storage differs');
    expect(f.sends).toEqual({ token: 0, portal: 0, broadcaster: 0 });
  });

  test('a changed planned class is refused before a transaction', async () => {
    const tuple = await predictL2Tuple(inputs);
    tuple.token.instance.originalContractClassId = new Fr(33).toString();
    const f = await fixture(tuple);
    await expect(f.apply()).rejects.toThrow('artifact or instantiation inputs changed');
    expect(f.sends).toEqual({ token: 0, portal: 0, broadcaster: 0 });
  });

  test('legacy import rejects a token supplied as a broadcaster', async () => {
    const token = await originalTokenDeploy(
      wallet,
      EthAddress.fromString(inputs.portal),
      inputs.name,
      inputs.symbol,
      inputs.decimals,
      { salt: new Fr(77), universalDeploy: true },
    ).getInstance();
    await expect(predictL2Tuple(inputs, { broadcaster: token })).rejects.toThrow('artifact or constructor inputs');
  });

  test('legacy import rejects different token metadata', async () => {
    const token = await originalTokenDeploy(wallet, EthAddress.fromString(inputs.portal), 'Other', inputs.symbol, 6, {
      salt: new Fr(77),
      universalDeploy: true,
    }).getInstance();
    await expect(predictL2Tuple(inputs, { token })).rejects.toThrow('artifact or constructor inputs');
  });

  test('a legacy random token and broadcaster are retained with no transactions', async () => {
    const token = await getContractInstanceFromInstantiationParams(OxideTokenContract.artifact, {
      salt: new Fr(81),
      deployer: sender.address,
      constructorArgs: [EthAddress.fromString(inputs.portal), inputs.name, inputs.symbol, inputs.decimals],
    });
    const broadcaster = await getContractInstanceFromInstantiationParams(BroadcasterContract.artifact, {
      salt: new Fr(82),
      deployer: sender.address,
    });
    const f = await fixture(await predictL2Tuple(inputs, { token, broadcaster }));
    f.live.set(token.address.toString(), token);
    f.live.set(broadcaster.address.toString(), broadcaster);
    f.setBound(token.address);
    await f.setStorage(EthAddress.fromString(inputs.portal).toField());
    await f.apply();
    expect(f.sends).toEqual({ token: 0, portal: 0, broadcaster: 0 });
    f.live.delete(broadcaster.address.toString());
    await expect(f.apply()).rejects.toThrow('External L2 broadcaster');
    expect(f.sends).toEqual({ token: 0, portal: 0, broadcaster: 0 });
  });
});
