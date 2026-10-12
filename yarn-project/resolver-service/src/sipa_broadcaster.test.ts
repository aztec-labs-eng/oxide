import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ContractInstanceWithAddress } from '@aztec-labs/stdlib/contract';
import { type ExecutionPayload, TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { DepositSubsidyAbi, ForwardingTableAbi, SipaIntent } from '@oxide/l1-contracts';
import {
  L1OperationCondition,
  L1OperationConditionKind,
  decodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Address, ContractFunctionRevertedError, type Hex, type PublicClient, decodeFunctionData } from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import { record } from './test_helpers.js';

const forwardingTable = EthAddress.random();
const portalA = EthAddress.random();
const portalB = EthAddress.random();
const l2TokenA = AztecAddress.fromStringUnsafe(new Fr(1).toString());
const l2TokenB = AztecAddress.fromStringUnsafe(new Fr(2).toString());
const broadcasterAddress = AztecAddress.fromStringUnsafe(new Fr(3).toString());
const recipient = AztecAddress.fromStringUnsafe(new Fr(4).toString());
const depositTokenA = EthAddress.random();
const depositTokenB = EthAddress.random();
const unlistedToken = EthAddress.random();
const subsidyA = EthAddress.random();
const subsidyB = EthAddress.random();
const txHash = TxHash.zero();

/** The portal that the forwarding table routes each listed deposit token to. */
const ROWS = new Map([
  [depositTokenA.toString(), portalA],
  [depositTokenB.toString(), portalB],
]);
/** The portal that each deposit subsidy serves. */
const SUBSIDY_PORTALS = new Map([
  [subsidyA.toString(), portalA],
  [subsidyB.toString(), portalB],
]);

const getContract = jest.fn<(address: AztecAddress) => Promise<ContractInstanceWithAddress | undefined>>();
const registerContract = jest.fn<(instance: ContractInstanceWithAddress) => Promise<void>>();
const sendTx = jest.fn<(payload: ExecutionPayload) => Promise<{ receipt: { txHash: TxHash } }>>();
const readContract =
  jest.fn<
    ({ address, functionName, args }: { address: Address; functionName: string; args?: unknown[] }) => Promise<unknown>
  >();

jest.unstable_mockModule('@oxide/oxide-lib/aztec_node_client.js', () => ({
  createNodeClient: () => ({ getNodeInfo: () => Promise.resolve({ realProofs: false }), getContract }),
}));
const { SipaBroadcaster } = await import('./sipa_broadcaster.js');

function createBroadcaster(subsidies: [EthAddress, EthAddress][] = [], sipaCode: Hex = '0x01') {
  const config: SipaBroadcasterConfig = {
    aztecNodeUrl: 'http://node.invalid',
    broadcasterAddress,
    accountSecret: Fr.ONE.toString(),
    accountSalt: Fr.ZERO.toString(),
    operationExecutor: EthAddress.random(),
    depositSubsidies: new Map(subsidies.map(([token, subsidy]) => [token.toString().toLowerCase(), subsidy])),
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

function resolution() {
  return record(EthAddress.random(), {
    forwardingTable,
    recipientCommitment: Fr.ONE.toString(),
    sharedSecretSalt: Fr.ONE.toString(),
    recoveryCommitment: Fr.ONE.toString(),
    recipientL2Address: recipient.toString(),
  });
}

/** The L1 operations of each sent transaction, decoded as deposit subsidy calls. */
function subsidizedSweeps() {
  return sendTx.mock.calls.flatMap(([payload]) =>
    payload.calls
      .filter(call => call.to.equals(broadcasterAddress))
      .map(call => {
        const [target, , bytesLen, ...fields] = call.args;
        const length = Number(bytesLen.toBigInt());
        const calldata = decodeL1OperationCalldata(length, fields.slice(0, Math.ceil(length / 31)));
        const { functionName, args } = decodeFunctionData({
          abi: DepositSubsidyAbi,
          data: `0x${calldata.toString('hex')}`,
        });
        return { target: EthAddress.fromField(target), functionName, args };
      }),
  );
}

/** The L2 tokens that each sent transaction notifies the recipient through. */
function notificationTargets() {
  return sendTx.mock.calls.map(([payload]) =>
    payload.calls
      .filter(call => call.name === 'notify_sipa_recipient')
      .map(call => {
        expect(call.args[0]).toEqual(recipient.toField());
        return call.to;
      }),
  );
}

beforeEach(() => {
  getContract.mockReset().mockImplementation(address => Promise.resolve({ address } as ContractInstanceWithAddress));
  registerContract.mockReset().mockResolvedValue(undefined);
  sendTx.mockReset().mockResolvedValue({ receipt: { txHash } });
  readContract.mockReset().mockImplementation(({ address, functionName, args }) => {
    const target = EthAddress.fromString(address).toString();
    if (functionName === 'rowFor' && forwardingTable.toString() === target) {
      const [token, intent] = args as [Address, SipaIntent];
      const portal = ROWS.get(EthAddress.fromString(token).toString());
      if (!portal || intent !== SipaIntent.Deposit) {
        return Promise.reject(new ContractFunctionRevertedError({ abi: ForwardingTableAbi, functionName }));
      }
      return Promise.resolve([portal.toString(), EthAddress.ZERO.toString(), 0n, 1n]);
    }
    if (functionName === 'PORTAL' && SUBSIDY_PORTALS.has(target)) {
      return Promise.resolve(SUBSIDY_PORTALS.get(target)!.toString());
    }
    if (functionName === 'L2_TOKEN' && portalA.toString() === target) {
      return Promise.resolve(l2TokenA.toString());
    }
    if (functionName === 'L2_TOKEN' && portalB.toString() === target) {
      return Promise.resolve(l2TokenB.toString());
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

const l2TokenReads = () =>
  readContract.mock.calls.filter(([args]) => args.functionName === 'L2_TOKEN').map(([args]) => args.address);

describe('SipaBroadcaster portal tokens', () => {
  it('notifies through the L2 token of each portal that a sweep reaches, and reuses the tokens', async () => {
    const broadcaster = createBroadcaster();
    await broadcaster.broadcast(resolution(), [depositTokenA]);
    await broadcaster.broadcast(resolution(), [depositTokenA, depositTokenB]);
    await broadcaster.broadcast(resolution(), [depositTokenB]);

    expect(notificationTargets()).toEqual([[l2TokenA], [l2TokenA, l2TokenB], [l2TokenB]]);
    expect(l2TokenReads()).toEqual([portalA.toString(), portalB.toString()]);
    expect(getContract.mock.calls.map(([address]) => address)).toEqual([broadcasterAddress, l2TokenA, l2TokenB]);
    expect(registerContract.mock.calls.map(([instance]) => instance.address)).toEqual([
      broadcasterAddress,
      l2TokenA,
      l2TokenB,
    ]);
  });

  it.each(['L2_TOKEN read', 'token lookup', 'token registration'])('retries after a failed %s', async stage => {
    const broadcaster = createBroadcaster();
    await broadcaster.broadcast(resolution(), [depositTokenA]);
    if (stage === 'L2_TOKEN read') {
      readContract.mockImplementationOnce(({ functionName }) => {
        expect(functionName).toBe('rowFor');
        return Promise.resolve([portalB.toString(), EthAddress.ZERO.toString(), 0n, 1n]);
      });
      readContract.mockRejectedValueOnce(new Error('L2_TOKEN read failed'));
    } else if (stage === 'token lookup') {
      getContract.mockResolvedValueOnce(undefined);
    } else {
      registerContract.mockRejectedValueOnce(new Error('token registration failed'));
    }

    await expect(broadcaster.broadcast(resolution(), [depositTokenB])).rejects.toThrow(
      stage === 'token lookup' ? `L2 token of portal ${portalB} not found` : `${stage} failed`,
    );
    expect(sendTx).toHaveBeenCalledTimes(1);

    await broadcaster.broadcast(resolution(), [depositTokenB]);
    await broadcaster.broadcast(resolution(), [depositTokenA]);
    expect(notificationTargets()).toEqual([[l2TokenA], [l2TokenB], [l2TokenA]]);
  });

  it('leaves out a token that the forwarding table does not list', async () => {
    const broadcaster = createBroadcaster();
    await broadcaster.broadcast(resolution(), [unlistedToken, depositTokenA]);
    const [[payload]] = sendTx.mock.calls;
    expect(payload.calls.filter(call => call.to.equals(broadcasterAddress))).toHaveLength(1);
    expect(notificationTargets()).toEqual([[l2TokenA]]);

    await expect(broadcaster.broadcast(resolution(), [unlistedToken])).rejects.toThrow('has no funded token');
    expect(sendTx).toHaveBeenCalledTimes(1);
  });

  it('rejects a record that predates the forwarding table', async () => {
    const broadcaster = createBroadcaster();
    const legacy = { ...resolution(), forwardingTable: undefined };
    await expect(broadcaster.broadcast(legacy, [depositTokenA])).rejects.toThrow('has no forwarding table');
    expect(sendTx).not.toHaveBeenCalled();
  });
});

describe('SipaBroadcaster deposit subsidies', () => {
  it('sweeps each token through its own deposit subsidy', async () => {
    const broadcaster = createBroadcaster([
      [depositTokenA, subsidyA],
      [depositTokenB, subsidyB],
    ]);
    await broadcaster.broadcast(resolution(), [depositTokenA, depositTokenB]);
    const sweeps = subsidizedSweeps();
    expect(sweeps.map(sweep => sweep.target)).toEqual([subsidyA, subsidyB]);
    expect(sweeps.map(sweep => (sweep.args?.[1] as Address).toLowerCase())).toEqual([
      depositTokenA.toString(),
      depositTokenB.toString(),
    ]);
  });

  it("rejects a token's deposit subsidy that serves another portal", async () => {
    const broadcaster = createBroadcaster([[depositTokenB, subsidyA]]);
    const mismatch = `deposit subsidy ${subsidyA} of ${depositTokenB} serves portal ${portalA}, not ${portalB}`;
    await expect(broadcaster.broadcast(resolution(), [depositTokenB])).rejects.toThrow(mismatch);
    expect(sendTx).not.toHaveBeenCalled();
    expect(getContract).not.toHaveBeenCalled();
  });
});

describe('SipaBroadcaster sweep operations', () => {
  it('deploys and sweeps an undeployed SIPA in one deposit subsidy call with the forwarding table', async () => {
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], '0x');
    await broadcaster.broadcast(resolution(), [depositTokenA]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(subsidyA);
    expect(sweep.functionName).toBe('deployAndSweepForSubsidy');
    expect(EthAddress.fromString(sweep.args?.[0] as Address)).toEqual(forwardingTable);
    expect(sweep.args?.[1]).toBe(SipaIntent.Deposit);
  });

  it.each([
    ['an undeployed', '0x' as Hex],
    ['a deployed', '0x01' as Hex],
  ])(
    'broadcasts the sweep of %s SIPA with a Balance condition in the encoding that older relayers decode',
    async (_state, sipaCode) => {
      const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], sipaCode);
      const funded = resolution();
      await broadcaster.broadcast(funded, [depositTokenA]);

      const [[payload]] = sendTx.mock.calls;
      const [kind, token, recipient] = payload.calls[1].args.slice(-3);
      const condition = L1OperationCondition.decode(
        Number(kind.toBigInt()),
        EthAddress.fromField(token),
        EthAddress.fromField(recipient),
      );
      expect(condition).toEqual(L1OperationCondition.balance(depositTokenA, funded.sipa));
      expect(condition.kind).toBe(L1OperationConditionKind.Balance);
    },
  );

  it('sweeps a deployed SIPA through the deposit subsidy without a deploy', async () => {
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]]);
    await broadcaster.broadcast(resolution(), [depositTokenA]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(subsidyA);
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
