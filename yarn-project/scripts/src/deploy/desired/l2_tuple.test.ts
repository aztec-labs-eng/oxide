import { AztecAddress } from '@aztec/aztec.js/addresses';
import { BatchCall } from '@aztec/aztec.js/contracts';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { UPDATES_VALUE_SIZE } from '@aztec/constants';
import { Fr } from '@aztec/foundation/curves/bn254';
import { type ContractInstanceWithAddress, getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import {
  DelayedPublicMutableValues,
  DelayedPublicMutableValuesWithHash,
  ScheduledDelayChange,
  ScheduledValueChange,
} from '@aztec/stdlib/delayed-public-mutable';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { predictOxideTokenInstance } from '@oxide/oxide-client/token.js';
import { TOKEN_UPDATE_DELAY } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { computeTokenImmutablesHash } from '@oxide/oxide-lib/token_immutables.js';

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
  type L2Inputs,
  type L2Node,
  type L2Portal,
  type L2Tuple,
  applyL2Tuple,
  broadcasterSalt,
  predictL2Tuple,
  recordInstance,
  tokenImmutables,
} from './l2_tuple.js';

const inputs: L2Inputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '31337',
  registry: '0x1111111111111111111111111111111111111111',
  rollupVersion: '1',
  portal: '0x2222222222222222222222222222222222222222',
  teeRegistry: '0x3333333333333333333333333333333333333333',
  name: 'Test token',
  symbol: 'TEST',
  decimals: 18,
};
const wallet = { registerContract: () => Promise.resolve() } as unknown as Wallet;
const sender = { wallet, address: AztecAddress.fromFieldUnsafe(new Fr(123)) };
const originalTokenDeploy = OxideTokenContract.deploy;
const originalBroadcasterDeploy = BroadcasterContract.deploy;

afterEach(() => {
  jest.restoreAllMocks();
});

async function tokenInstance(overrides: Partial<L2Inputs> = {}) {
  return await predictOxideTokenInstance(tokenImmutables({ ...inputs, ...overrides }));
}

async function fixture(tuple?: L2Tuple) {
  tuple ??= await predictL2Tuple(inputs);
  const live = new Map<string, ContractInstanceWithAddress>();
  const registryStorage = new Map<string, Fr>();
  let bound = AztecAddress.ZERO;
  const sends = { token: 0, lock: 0, portal: 0, broadcaster: 0 };
  let fail: 'token' | 'portal' | 'broadcaster' | undefined;
  const lock = async (token: AztecAddress) => {
    const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(token);
    const values = new DelayedPublicMutableValues(
      ScheduledValueChange.empty(UPDATES_VALUE_SIZE),
      new ScheduledDelayChange(undefined, BigInt(TOKEN_UPDATE_DELAY), 0n),
    );
    await values.writeToTree(delayedPublicMutableSlot, (slot, value) => {
      registryStorage.set(slot.toString(), value);
      return Promise.resolve();
    });
  };
  const node: L2Node = {
    getContract: address => Promise.resolve(live.get(address.toString())),
    getPublicStorageAt: (_block, _address, slot) => Promise.resolve(registryStorage.get(slot.toString()) ?? Fr.ZERO),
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
    jest.spyOn(method, 'register').mockImplementation(() =>
      Promise.resolve({
        methods: {
          // eslint-disable-next-line camelcase
          lock_update_delay: () => ({}),
          // eslint-disable-next-line camelcase
          store_immutables: () => ({ simulate: () => Promise.resolve() }),
        },
      } as never),
    );
    return method;
  });
  // The batch is the publish and the lock in one tx.
  jest.spyOn(BatchCall.prototype, 'send').mockImplementation(async function (this: BatchCall) {
    sends.token++;
    const [publish] = (this as unknown as { interactions: [ReturnType<typeof originalTokenDeploy>] }).interactions;
    const instance = await publish.getInstance();
    live.set(instance.address.toString(), instance);
    await lock(instance.address);
    if (fail === 'token') {
      throw new Error('lost token response');
    }
    return {} as never;
  });
  jest.spyOn(OxideTokenContract, 'at').mockImplementation(
    address =>
      ({
        methods: {
          // eslint-disable-next-line camelcase
          store_immutables: () => ({ simulate: () => Promise.resolve() }),
          // eslint-disable-next-line camelcase
          lock_update_delay: () => ({
            send: async () => {
              sends.lock++;
              await lock(address);
            },
          }),
        },
      }) as never,
  );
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
    lock,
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
  test('the generated publish methods predict the same full instances before a wallet or sender exists', async () => {
    const predicted = await predictL2Tuple(inputs);
    const token = originalTokenDeploy(wallet, {
      salt: Fr.ZERO,
      immutablesHash: await computeTokenImmutablesHash(tokenImmutables(inputs)),
      universalDeploy: true,
    });
    const broadcaster = originalBroadcasterDeploy(wallet, { salt: broadcasterSalt(inputs), universalDeploy: true });
    expect(recordInstance(await token.getInstance())).toEqual(predicted.token!.instance);
    expect(recordInstance(await broadcaster.getInstance())).toEqual(predicted.broadcaster.instance);
    expect(Buffer.byteLength(JSON.stringify(predicted))).toBeLessThan(4096);
  });

  test('without a TeeRegistry the tuple has no token and the same broadcaster', async () => {
    const pending = await predictL2Tuple({ ...inputs, teeRegistry: null });
    expect(pending.token).toBeNull();
    expect(pending.broadcaster).toEqual((await predictL2Tuple(inputs)).broadcaster);
  });

  test('the token identity is its immutables: the label keeps it and another env changes only the broadcaster', async () => {
    const one = await predictL2Tuple(inputs);
    const two = await predictL2Tuple({ ...inputs, version: 'v11' });
    const other = await predictL2Tuple({ ...inputs, deploymentEnv: 'dev' });
    expect(two).toEqual({ ...one, inputs: { ...one.inputs, version: 'v11' } });
    expect(other.token!.instance).toEqual(one.token!.instance);
    expect(other.broadcaster.instance.address).not.toBe(one.broadcaster.instance.address);
  });

  test.each(['portal', 'teeRegistry', 'name', 'symbol', 'decimals'] as const)(
    'changing %s changes only the token identity',
    async key => {
      const one = await predictL2Tuple(inputs);
      const value = {
        portal: inputs.registry,
        teeRegistry: inputs.registry,
        name: 'different',
        symbol: 'DIFF',
        decimals: 6,
      }[key];
      const two = await predictL2Tuple({ ...inputs, [key]: value });
      expect(two.token!.instance.address).not.toBe(one.token!.instance.address);
      expect(two.broadcaster.instance).toEqual(one.broadcaster.instance);
    },
  );

  test('a completed tuple needs no transaction on retry', async () => {
    const f = await fixture();
    await expect(f.apply()).resolves.toEqual({
      tokenPublished: true,
      tokenLocked: true,
      portalInitialized: true,
      broadcasterPublished: true,
    });
    await f.apply();
    expect(f.sends).toEqual({ token: 1, lock: 0, portal: 1, broadcaster: 1 });
  });

  test.each(['token', 'portal', 'broadcaster'] as const)(
    'a lost %s response recovers from chain state',
    async boundary => {
      const f = await fixture();
      f.setFailure(boundary);
      await expect(f.apply()).rejects.toThrow(`lost ${boundary} response`);
      f.setFailure(undefined);
      await f.apply();
      expect(f.sends).toEqual({ token: 1, lock: 0, portal: 1, broadcaster: 1 });
    },
  );

  test('a token that someone else published without the lock is locked, not published', async () => {
    const f = await fixture();
    const instance = await tokenInstance();
    f.live.set(instance.address.toString(), instance);
    await f.apply();
    expect(f.sends).toEqual({ token: 0, lock: 1, portal: 1, broadcaster: 1 });
  });

  test('a token that someone else published and locked needs no token transaction', async () => {
    const f = await fixture();
    const instance = await tokenInstance();
    f.live.set(instance.address.toString(), instance);
    await f.lock(instance.address);
    await f.apply();
    expect(f.sends).toEqual({ token: 0, lock: 0, portal: 1, broadcaster: 1 });
  });

  test('a conflicting portal binding prevents every transaction', async () => {
    const f = await fixture();
    f.setBound(AztecAddress.fromFieldUnsafe(new Fr(55)));
    await expect(f.apply()).rejects.toThrow('different L2 token');
    expect(f.sends).toEqual({ token: 0, lock: 0, portal: 0, broadcaster: 0 });
  });

  test('a portal bound to an unpublished token prevents every transaction', async () => {
    const f = await fixture();
    f.setBound(AztecAddress.fromStringUnsafe(f.tuple.token!.instance.address));
    await expect(f.apply()).rejects.toThrow('not published');
    expect(f.sends).toEqual({ token: 0, lock: 0, portal: 0, broadcaster: 0 });
  });

  test('a changed planned class is refused before a transaction', async () => {
    const tuple = await predictL2Tuple(inputs);
    tuple.token!.instance.originalContractClassId = new Fr(33).toString();
    const f = await fixture(tuple);
    await expect(f.apply()).rejects.toThrow('artifact or instantiation inputs changed');
    expect(f.sends).toEqual({ token: 0, lock: 0, portal: 0, broadcaster: 0 });
  });

  test('import rejects a token supplied as a broadcaster', async () => {
    await expect(predictL2Tuple(inputs, { broadcaster: await tokenInstance() })).rejects.toThrow(
      'artifact or its inputs',
    );
  });

  test('import rejects a token published under a deployer', async () => {
    const token = await getContractInstanceFromInstantiationParams(OxideTokenContract.artifact, {
      salt: Fr.ZERO,
      immutablesHash: await computeTokenImmutablesHash(tokenImmutables(inputs)),
      deployer: sender.address,
    });
    await expect(predictL2Tuple(inputs, { token })).rejects.toThrow('artifact or its inputs');
  });

  test('import rejects a token with other immutables', async () => {
    const token = await tokenInstance({ symbol: 'OTHER' });
    await expect(predictL2Tuple(inputs, { token })).rejects.toThrow('artifact or its inputs');
  });

  test('an imported token and a broadcaster at another salt are retained with no transactions', async () => {
    const token = await tokenInstance();
    const broadcaster = await getContractInstanceFromInstantiationParams(BroadcasterContract.artifact, {
      salt: new Fr(82),
      deployer: sender.address,
    });
    const f = await fixture(await predictL2Tuple(inputs, { token, broadcaster }));
    f.live.set(token.address.toString(), token);
    f.live.set(broadcaster.address.toString(), broadcaster);
    await f.lock(token.address);
    f.setBound(token.address);
    await f.apply();
    expect(f.sends).toEqual({ token: 0, lock: 0, portal: 0, broadcaster: 0 });
    f.live.delete(broadcaster.address.toString());
    await expect(f.apply()).rejects.toThrow('External L2 broadcaster');
    expect(f.sends).toEqual({ token: 0, lock: 0, portal: 0, broadcaster: 0 });
  });
});
