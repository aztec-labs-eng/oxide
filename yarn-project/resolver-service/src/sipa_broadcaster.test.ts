import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ContractInstanceWithAddress } from '@aztec-labs/stdlib/contract';
import { type ExecutionPayload, TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { DepositSubsidyAbi, SipaIntent } from '@oxide/l1-contracts';
import {
  L1OperationCondition,
  L1OperationConditionKind,
  decodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { DepositSubsidyAbi, SipaIntent } from '@oxide/l1-contracts';
import {
  L1OperationCondition,
  L1OperationConditionKind,
  decodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, decodeFunctionData } from 'viem';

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
  jest.fn<({ address, functionName }: { address: Address; functionName: string }) => Promise<string>>();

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
  it("sends notifications through each record's token and reuses tokens across portal changes", async () => {
    const broadcaster = createBroadcaster();
    for (const portal of [portalA, portalB, EthAddress.fromString(portalA.toString())]) {
      await expect(broadcaster.broadcast(resolution(portal), [depositToken])).resolves.toEqual(txHash);
    }

    expect(notificationTargets()).toEqual([tokenA, tokenB, tokenA]);
    expect(readContract.mock.calls.map(([args]) => args.address)).toEqual([portalA.toString(), portalB.toString()]);
    expect(getContract.mock.calls.map(([address]) => address)).toEqual([broadcasterAddress, tokenA, tokenB]);
    expect(registerContract.mock.calls.map(([instance]) => instance.address)).toEqual([
      broadcasterAddress,
      tokenA,
      tokenB,
    ]);
  });

  it.each(['portal read', 'token lookup', 'token registration'])('retries after a failed %s', async stage => {
    const broadcaster = createBroadcaster();
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    if (stage === 'portal read') {
      readContract.mockRejectedValueOnce(new Error('portal read failed'));
    } else if (stage === 'token lookup') {
      getContract.mockResolvedValueOnce(undefined);
    } else {
      registerContract.mockRejectedValueOnce(new Error('token registration failed'));
    }

    const recordB = resolution(portalB);
    await expect(broadcaster.broadcast(recordB, [depositToken])).rejects.toThrow(
      stage === 'token lookup' ? `L2 token of portal ${portalB} not found` : `${stage} failed`,
    );
    expect(sendTx).toHaveBeenCalledTimes(1);

    await broadcaster.broadcast(recordB, [depositToken]);
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    expect(notificationTargets()).toEqual([tokenA, tokenB, tokenA]);
    expect(readContract.mock.calls.map(([args]) => args.address)).toEqual([
      portalA.toString(),
      portalB.toString(),
      portalB.toString(),
    ]);
  });

  it('rejects another portal when a deposit subsidy is configured', async () => {
    const broadcaster = createBroadcaster(depositSubsidy);
    const recordB = resolution(portalB);
    const mismatch = `deposit subsidy ${depositSubsidy} serves portal ${portalA}, not ${portalB}`;
    await expect(broadcaster.broadcast(recordB, [depositToken])).rejects.toThrow(mismatch);
    expect(sendTx).not.toHaveBeenCalled();
    expect(getContract).not.toHaveBeenCalled();

    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    await expect(broadcaster.broadcast(recordB, [depositToken])).rejects.toThrow(mismatch);
    expect(notificationTargets()).toEqual([tokenA]);
    expect(readContract.mock.calls.map(([args]) => args.functionName)).toEqual(['PORTAL', 'L2_TOKEN']);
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

  it('sweeps a deployed SIPA through the deposit subsidy without a deploy', async () => {
    const broadcaster = createBroadcaster(depositSubsidy);
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(depositSubsidy);
    expect(sweep.functionName).toBe('sweepForSubsidy');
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

  it('sweeps a deployed SIPA through the deposit subsidy without a deploy', async () => {
    const broadcaster = createBroadcaster(depositSubsidy);
    await broadcaster.broadcast(resolution(portalA), [depositToken]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(depositSubsidy);
    expect(sweep.functionName).toBe('sweepForSubsidy');
  });
});
