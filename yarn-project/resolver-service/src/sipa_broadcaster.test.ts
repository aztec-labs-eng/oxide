import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ContractInstanceWithAddress } from '@aztec-labs/stdlib/contract';
import { type ExecutionPayload, TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { DepositSubsidyAbi, MULTICALL3_ADDRESS, SIPAAbi, SipaIntent } from '@oxide/l1-contracts';
import {
  L1OperationCondition,
  L1OperationConditionKind,
  decodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, decodeFunctionData, multicall3Abi } from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import { record } from './test_helpers.js';

const portalA = EthAddress.random();
const portalB = EthAddress.random();
const tokenA = AztecAddress.fromStringUnsafe(new Fr(1).toString());
const tokenB = AztecAddress.fromStringUnsafe(new Fr(2).toString());
const broadcasterAddress = AztecAddress.fromStringUnsafe(new Fr(3).toString());
const recipient = AztecAddress.fromStringUnsafe(new Fr(4).toString());
const depositToken = EthAddress.random();
const depositSubsidy = EthAddress.random();
const txHash = TxHash.zero();

const getContract = jest.fn<(address: AztecAddress) => Promise<ContractInstanceWithAddress | undefined>>();
const registerContract = jest.fn<(instance: ContractInstanceWithAddress) => Promise<void>>();
const sendTx = jest.fn<(payload: ExecutionPayload) => Promise<{ receipt: { txHash: TxHash } }>>();
const readContract =
  jest.fn<(args: { address: Address; functionName: string; args?: readonly unknown[] }) => Promise<unknown>>();

jest.unstable_mockModule('@oxide/oxide-lib/aztec_node_client.js', () => ({
  createNodeClient: () => ({ getNodeInfo: () => Promise.resolve({ realProofs: false }), getContract }),
}));
const { SipaBroadcaster } = await import('./sipa_broadcaster.js');

function createBroadcaster(subsidy?: EthAddress, sipaCode: Hex = '0x01') {
  const config: SipaBroadcasterConfig = {
    aztecNodeUrl: 'http://node.invalid',
    broadcasterAddress,
    accountSecret: Fr.ONE.toString(),
    accountSalt: Fr.ZERO.toString(),
    operationExecutor: EthAddress.random(),
    depositSubsidy: subsidy,
  };
  return new SipaBroadcaster(config, {
    publicClient: {
      readContract,
      getCode: () => Promise.resolve(sipaCode),
      getChainId: () => Promise.resolve(31337),
    } as unknown as PublicClient,
    sipaFactory: EthAddress.random(),
    forwardingTable: EthAddress.random(),
    depositSIPAImplementationFor: () => Promise.resolve(EthAddress.random()),
  });
}

function resolution(portal: EthAddress) {
  return record(EthAddress.random(), {
    portal,
    recipientCommitment: Fr.ONE.toString(),
    sharedSecretSalt: Fr.ONE.toString(),
    recoveryCommitment: Fr.ONE.toString(),
    recipientL2Address: recipient.toString(),
  });
}

function subsidizedSweeps() {
  return sendTx.mock.calls.map(([payload]) => {
    const [target, , bytesLen, ...fields] = payload.calls[1].args;
    const length = Number(bytesLen.toBigInt());
    const calldata = decodeL1OperationCalldata(length, fields.slice(0, Math.ceil(length / 31)));
    const { functionName, args } = decodeFunctionData({
      abi: DepositSubsidyAbi,
      data: `0x${calldata.toString('hex')}`,
    });
    return { target: EthAddress.fromField(target), functionName, args };
  });
}

function notificationTargets() {
  return sendTx.mock.calls.map(([payload]) => {
    expect(payload.calls).toHaveLength(2);
    expect(payload.calls[0].name).toBe('notify_sipa_recipient');
    expect(payload.calls[0].args[0]).toEqual(recipient.toField());
    expect(payload.calls[1].to).toEqual(broadcasterAddress);
    return payload.calls[0].to;
  });
}

beforeEach(() => {
  getContract.mockReset().mockImplementation(address => Promise.resolve({ address } as ContractInstanceWithAddress));
  registerContract.mockReset().mockResolvedValue(undefined);
  sendTx.mockReset().mockResolvedValue({ receipt: { txHash } });
  readContract.mockReset().mockImplementation(({ address, functionName }) => {
    if (functionName === 'PORTAL' && depositSubsidy.equals(EthAddress.fromString(address))) {
      return Promise.resolve(portalA.toString());
    }
    if (functionName === 'TOKEN' && depositSubsidy.equals(EthAddress.fromString(address))) {
      return Promise.resolve(depositToken.toString());
    }
    if (functionName === '$allowedTables' && depositSubsidy.equals(EthAddress.fromString(address))) {
      return Promise.resolve(true);
    }
    if (functionName === 'rowFor') {
      return Promise.resolve([portalA.toString(), 0n, 0n, EthAddress.ZERO.toString()]);
    }
    if (functionName === 'L2_TOKEN') {
      if (portalA.equals(EthAddress.fromString(address))) {
        return Promise.resolve(tokenA.toString());
      }
      if (portalB.equals(EthAddress.fromString(address))) {
        return Promise.resolve(tokenB.toString());
      }
    }
    throw new Error(`unexpected contract read: ${address}.${functionName}`);
  });
  jest.spyOn(EmbeddedWallet, 'create').mockResolvedValue({
    createSchnorrAccount: () => Promise.resolve({ address: recipient }),
    getContractMetadata: () => Promise.resolve({ initializationStatus: ContractInitializationStatus.INITIALIZED }),
    registerContract,
    sendTx,
  } as unknown as EmbeddedWallet);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SipaBroadcaster portal tokens', () => {
  it("sends notifications through each funded token's portal and reuses tokens across portal changes", async () => {
    const broadcaster = createBroadcaster();
    readContract.mockImplementation(({ address, functionName, args }) => {
      if (functionName === 'rowFor') {
        const token = EthAddress.fromString(args?.[0] as string);
        const portal = token.equals(depositToken) ? portalA : portalB;
        return Promise.resolve([portal.toString(), 0n, 0n, EthAddress.ZERO.toString()]);
      }
      if (functionName === 'L2_TOKEN') {
        if (portalA.equals(EthAddress.fromString(address))) {
          return Promise.resolve(tokenA.toString());
        }
        if (portalB.equals(EthAddress.fromString(address))) {
          return Promise.resolve(tokenB.toString());
        }
      }
      throw new Error(`unexpected contract read: ${address}.${functionName}`);
    });
    const otherToken = EthAddress.random();
    await expect(broadcaster.broadcast(resolution(portalA), [depositToken])).resolves.toEqual(txHash);
    await expect(broadcaster.broadcast(resolution(portalA), [otherToken])).resolves.toEqual(txHash);
    await expect(broadcaster.broadcast(resolution(portalA), [depositToken])).resolves.toEqual(txHash);

    expect(notificationTargets()).toEqual([tokenA, tokenB, tokenA]);
    expect(getContract.mock.calls.map(([address]) => address)).toEqual([broadcasterAddress, tokenA, tokenB]);
    expect(registerContract.mock.calls.map(([instance]) => instance.address)).toEqual([
      broadcasterAddress,
      tokenA,
      tokenB,
    ]);
  });

  it.each(['portal read', 'token lookup', 'token registration'])('retries after a failed %s', async stage => {
    const otherToken = EthAddress.random();
    const broadcaster = createBroadcaster();
    readContract.mockImplementation(({ address, functionName, args }) => {
      if (functionName === 'rowFor') {
        const token = EthAddress.fromString(args?.[0] as string);
        const portal = token.equals(depositToken) ? portalA : portalB;
        return Promise.resolve([portal.toString(), 0n, 0n, EthAddress.ZERO.toString()]);
      }
      if (functionName === 'L2_TOKEN') {
        if (portalA.equals(EthAddress.fromString(address))) {
          return Promise.resolve(tokenA.toString());
        }
        if (portalB.equals(EthAddress.fromString(address))) {
          return Promise.resolve(tokenB.toString());
        }
      }
      throw new Error(`unexpected contract read: ${address}.${functionName}`);
    });
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    if (stage === 'portal read') {
      readContract.mockRejectedValueOnce(new Error('portal read failed'));
    } else if (stage === 'token lookup') {
      getContract.mockResolvedValueOnce(undefined);
    } else {
      registerContract.mockRejectedValueOnce(new Error('token registration failed'));
    }

    const recordB = resolution(portalA);
    await expect(broadcaster.broadcast(recordB, [otherToken])).rejects.toThrow(
      stage === 'token lookup' ? `L2 token of portal ${portalB} not found` : `${stage} failed`,
    );
    expect(sendTx).toHaveBeenCalledTimes(1);

    await broadcaster.broadcast(recordB, [otherToken]);
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    expect(notificationTargets()).toEqual([tokenA, tokenB, tokenA]);
  });

  it('uses a bare sweep when the subsidy does not serve the token portal', async () => {
    const otherToken = EthAddress.random();
    const broadcaster = createBroadcaster(depositSubsidy);
    readContract.mockImplementation(({ address, functionName, args }) => {
      if (functionName === 'PORTAL' && depositSubsidy.equals(EthAddress.fromString(address))) {
        return Promise.resolve(portalA.toString());
      }
      if (functionName === 'TOKEN' && depositSubsidy.equals(EthAddress.fromString(address))) {
        return Promise.resolve(depositToken.toString());
      }
      if (functionName === '$allowedTables' && depositSubsidy.equals(EthAddress.fromString(address))) {
        return Promise.resolve(true);
      }
      if (functionName === 'rowFor') {
        const token = EthAddress.fromString(args?.[0] as string);
        const portal = token.equals(depositToken) ? portalA : portalB;
        return Promise.resolve([portal.toString(), 0n, 0n, EthAddress.ZERO.toString()]);
      }
      if (functionName === 'L2_TOKEN') {
        if (portalA.equals(EthAddress.fromString(address))) {
          return Promise.resolve(tokenA.toString());
        }
        if (portalB.equals(EthAddress.fromString(address))) {
          return Promise.resolve(tokenB.toString());
        }
      }
      throw new Error(`unexpected contract read: ${address}.${functionName}`);
    });

    await broadcaster.broadcast(resolution(portalA), [otherToken]);
    const [[bare]] = sendTx.mock.calls;
    expect(bare.calls[1].to).toEqual(broadcasterAddress);

    sendTx.mockClear();
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    const [subsidized] = subsidizedSweeps();
    expect(subsidized.target).toEqual(depositSubsidy);
    expect(subsidized.functionName).toBe('sweepForSubsidy');
  });
});

describe('SipaBroadcaster sweep operations', () => {
  it('deploys and sweeps an undeployed SIPA in one deposit subsidy call', async () => {
    const broadcaster = createBroadcaster(depositSubsidy, '0x');
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(depositSubsidy);
    expect(sweep.functionName).toBe('deployAndSweepForSubsidy');
    expect(sweep.args?.[0]).toBe(SipaIntent.Deposit);
  });

  it.each([
    ['an undeployed', '0x' as Hex],
    ['a deployed', '0x01' as Hex],
  ])(
    'broadcasts the sweep of %s SIPA with a Balance condition in the encoding that older relayers decode',
    async (_state, sipaCode) => {
      const broadcaster = createBroadcaster(depositSubsidy, sipaCode);
      const funded = resolution(portalA);
      await broadcaster.broadcast(funded, [depositToken]);

      const [[payload]] = sendTx.mock.calls;
      const [kind, token, recipient] = payload.calls[1].args.slice(-3);
      const condition = L1OperationCondition.decode(
        Number(kind.toBigInt()),
        EthAddress.fromField(token),
        EthAddress.fromField(recipient),
      );
      expect(condition).toEqual(L1OperationCondition.balance(depositToken, funded.sipa));
      expect(condition.kind).toBe(L1OperationConditionKind.Balance);
    },
  );

  it.each(['0x', '0x01'] as Hex[])('uses a bare sweep after table permission is revoked (code %s)', async sipaCode => {
    const broadcaster = createBroadcaster(depositSubsidy, sipaCode);
    const funded = { ...resolution(portalA), forwardingTable: EthAddress.random() };
    const originalRead = readContract.getMockImplementation()!;
    let allowed = true;
    const permissionReads: Address[] = [];
    readContract.mockImplementation(args => {
      if (args.functionName === '$allowedTables') {
        permissionReads.push(args.args?.[0] as Address);
        return Promise.resolve(allowed);
      }
      return originalRead(args);
    });

    await broadcaster.broadcast(funded, [depositToken]);
    expect(subsidizedSweeps()[0].target).toEqual(depositSubsidy);

    allowed = false;
    sendTx.mockClear();
    await broadcaster.broadcast(funded, [depositToken]);
    const [[payload]] = sendTx.mock.calls;
    const [target, , bytesLen, ...fields] = payload.calls[1].args;
    const length = Number(bytesLen.toBigInt());
    const data =
      `0x${decodeL1OperationCalldata(length, fields.slice(0, Math.ceil(length / 31))).toString('hex')}` as Hex;
    if (sipaCode === '0x') {
      expect(EthAddress.fromField(target)).toEqual(EthAddress.fromString(MULTICALL3_ADDRESS));
      const decoded = decodeFunctionData({ abi: multicall3Abi, data });
      expect(decoded.functionName).toBe('aggregate3');
      if (decoded.functionName === 'aggregate3') {
        expect(EthAddress.fromString(decoded.args[0][1].target)).toEqual(funded.sipa);
        expect(decodeFunctionData({ abi: SIPAAbi, data: decoded.args[0][1].callData }).functionName).toBe('sweep');
      }
    } else {
      expect(EthAddress.fromField(target)).toEqual(funded.sipa);
      expect(decodeFunctionData({ abi: SIPAAbi, data }).functionName).toBe('sweep');
    }
    expect(permissionReads).toEqual([funded.forwardingTable.toString(), funded.forwardingTable.toString()]);
  });

  it('retries a failed subsidy table-permission read before broadcasting', async () => {
    const broadcaster = createBroadcaster(depositSubsidy);
    const originalRead = readContract.getMockImplementation()!;
    const failure = new Error('RPC request timed out');
    let fail = true;
    readContract.mockImplementation(args => {
      if (args.functionName === '$allowedTables' && fail) {
        return Promise.reject(failure);
      }
      return originalRead(args);
    });
    const funded = resolution(portalA);

    await expect(broadcaster.broadcast(funded, [depositToken])).rejects.toBe(failure);
    expect(sendTx).not.toHaveBeenCalled();

    fail = false;
    await broadcaster.broadcast(funded, [depositToken]);
    expect(subsidizedSweeps()[0].target).toEqual(depositSubsidy);
  });

  it('sweeps a deployed SIPA through the deposit subsidy without a deploy', async () => {
    const broadcaster = createBroadcaster(depositSubsidy);
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(depositSubsidy);
    expect(sweep.functionName).toBe('sweepForSubsidy');
  });
});
