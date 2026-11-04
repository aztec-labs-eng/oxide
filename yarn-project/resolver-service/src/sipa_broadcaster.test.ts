import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ContractInstanceWithAddress } from '@aztec-labs/stdlib/contract';
import { type ExecutionPayload, TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import {
  DepositSubsidyAbi,
  ForwardingTableAbi,
  MAINNET_CHAIN_ID,
  MAINNET_DAI,
  MAINNET_USDC,
  MAINNET_USDT,
  SipaIntent,
  computeSIPAAddress,
  decodeSipaSweepOperation,
  encodeDepositIntentData,
} from '@oxide/l1-contracts';
import {
  L1OperationCondition,
  L1OperationConditionKind,
  decodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  decodeFunctionData,
  keccak256,
} from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import type { SipaGeneration } from './sipa_generations.js';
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
const subsidyDai = EthAddress.random();
const txHash = TxHash.zero();

/** The current generation, and an earlier one with its own factory and subsidy. */
const sipaFactory = EthAddress.random();
const implementation = EthAddress.random();
const oldFactory = EthAddress.random();
const oldImplementation = EthAddress.random();
const oldSubsidyA = EthAddress.random();
/** The deposit implementation that each factory deploys now. */
const IMPLEMENTATIONS = new Map([
  [sipaFactory.toString(), implementation],
  [oldFactory.toString(), oldImplementation],
]);

/** The portal that the forwarding table routes each listed deposit token to. On mainnet, the table lists only DAI. */
const ROWS = new Map([
  [depositTokenA.toString(), portalA],
  [depositTokenB.toString(), portalB],
  [MAINNET_DAI.toString(), portalA],
]);
/** The factory, payout token and portal that each deposit subsidy is bound to. */
const SUBSIDIES = new Map<string, { SIPA_FACTORY: EthAddress; TOKEN: EthAddress; PORTAL: EthAddress }>([
  [subsidyA.toString(), { SIPA_FACTORY: sipaFactory, TOKEN: depositTokenA, PORTAL: portalA }],
  [subsidyB.toString(), { SIPA_FACTORY: sipaFactory, TOKEN: depositTokenB, PORTAL: portalB }],
  [subsidyDai.toString(), { SIPA_FACTORY: sipaFactory, TOKEN: MAINNET_DAI, PORTAL: portalA }],
  [oldSubsidyA.toString(), { SIPA_FACTORY: oldFactory, TOKEN: depositTokenA, PORTAL: portalA }],
]);

/** The address that the factory derives for the implementation and the recovery commitment. */
function predict(factory: EthAddress, impl: EthAddress, recoveryCommitment: Hex): EthAddress {
  return EthAddress.fromString(
    computeSIPAAddress(factory.toString() as Address, {
      implementation: impl.toString() as Address,
      intentHash: keccak256(encodeDepositIntentData(Fr.ONE.toString())),
      recoveryCommitment,
      rollupVersion: 1n,
      resweepable: true,
      forwardingTable: forwardingTable.toString() as Address,
    }),
  );
}

/** The earlier generation, as the manifest lists it. */
const oldGeneration: SipaGeneration = {
  sipaFactory: oldFactory,
  depositImplementation: oldImplementation,
  depositSubsidies: [oldSubsidyA],
};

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

const manifestGenerations = jest.fn<(chainId: bigint, refresh: boolean) => Promise<SipaGeneration[]>>();

function createBroadcaster(
  subsidies: [EthAddress, EthAddress][] = [],
  sipaCode: Hex = '0x01',
  chainId = 31337,
  withManifest = false,
) {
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
      getChainId: () => Promise.resolve(chainId),
    } as unknown as PublicClient,
    sipaFactory,
    depositSIPAImplementationFor: () => Promise.resolve(IMPLEMENTATIONS.get(sipaFactory.toString())!),
    manifestGenerations: withManifest ? manifestGenerations : undefined,
  });
}

/** A resolution whose address the given factory and implementation derive. */
function resolution(factory = sipaFactory, impl = implementation) {
  const recoveryCommitment = Fr.random().toString();
  return record(predict(factory, impl, recoveryCommitment), {
    forwardingTable,
    recipientCommitment: Fr.ONE.toString(),
    sharedSecretSalt: Fr.ONE.toString(),
    recoveryCommitment,
    recipientL2Address: recipient.toString(),
  });
}

/** The L1 operations of each sent transaction: their target and calldata. */
function operations() {
  return sendTx.mock.calls.flatMap(([payload]) =>
    payload.calls
      .filter(call => call.to.equals(broadcasterAddress))
      .map(call => {
        const [target, payoutToken, bytesLen, ...fields] = call.args;
        const length = Number(bytesLen.toBigInt());
        return {
          target: EthAddress.fromField(target),
          payoutToken: EthAddress.fromField(payoutToken),
          calldata: decodeL1OperationCalldata(length, fields.slice(0, Math.ceil(length / 31))),
        };
      }),
  );
}

/** The L1 operations of each sent transaction, decoded as deposit subsidy calls. */
function subsidizedSweeps() {
  return sendTx.mock.calls.flatMap(([payload]) =>
    payload.calls
      .filter(call => call.to.equals(broadcasterAddress))
      .map(call => {
        const [target, payoutToken, bytesLen, ...fields] = call.args;
        const length = Number(bytesLen.toBigInt());
        const calldata = decodeL1OperationCalldata(length, fields.slice(0, Math.ceil(length / 31)));
        const { functionName, args } = decodeFunctionData({
          abi: DepositSubsidyAbi,
          data: `0x${calldata.toString('hex')}`,
        });
        return {
          target: EthAddress.fromField(target),
          payoutToken: EthAddress.fromField(payoutToken),
          functionName,
          args,
        };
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
  manifestGenerations.mockReset().mockResolvedValue([oldGeneration]);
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
    const subsidy = SUBSIDIES.get(target);
    if (subsidy && (functionName === 'SIPA_FACTORY' || functionName === 'TOKEN' || functionName === 'PORTAL')) {
      return Promise.resolve(subsidy[functionName].toString());
    }
    if (functionName === 'implementationFor' && IMPLEMENTATIONS.has(target)) {
      return Promise.resolve(IMPLEMENTATIONS.get(target)!.toString());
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

  it('does not use a configured subsidy that is bound to another payout token', async () => {
    const broadcaster = createBroadcaster([[depositTokenB, subsidyA]]);
    const funded = resolution();
    await broadcaster.broadcast(funded, [depositTokenB]);
    // The SIPA is deployed, so the sweep without a subsidy calls the SIPA itself.
    expect(operations().map(operation => operation.target)).toEqual([funded.sipa]);
  });

  it('rejects a sweep when the subsidies of its factory and payout token serve another portal', async () => {
    const wrongPortal = EthAddress.random();
    SUBSIDIES.set(wrongPortal.toString(), { SIPA_FACTORY: sipaFactory, TOKEN: depositTokenB, PORTAL: portalA });
    try {
      const broadcaster = createBroadcaster([[depositTokenB, wrongPortal]]);
      await expect(broadcaster.broadcast(resolution(), [depositTokenB])).rejects.toThrow(
        `the deposit subsidies of ${depositTokenB} on factory ${sipaFactory} serve portals ${portalA}, not ${portalB}`,
      );
      expect(sendTx).not.toHaveBeenCalled();
      expect(getContract).not.toHaveBeenCalled();
    } finally {
      SUBSIDIES.delete(wrongPortal.toString());
    }
  });
});

describe('SipaBroadcaster on mainnet', () => {
  it('routes USDC and USDT by the DAI row and subsidy, and sweeps the funded tokens', async () => {
    const broadcaster = createBroadcaster([[MAINNET_DAI, subsidyDai]], '0x01', Number(MAINNET_CHAIN_ID));
    const funded = resolution();
    await broadcaster.broadcast(funded, [MAINNET_USDC, MAINNET_USDT]);

    const sweeps = subsidizedSweeps();
    expect(sweeps.map(sweep => sweep.target)).toEqual([subsidyDai, subsidyDai]);
    expect(sweeps.map(sweep => sweep.payoutToken)).toEqual([MAINNET_DAI, MAINNET_DAI]);
    expect(sweeps.map(sweep => EthAddress.fromString(sweep.args?.[1] as Address))).toEqual([
      MAINNET_USDC,
      MAINNET_USDT,
    ]);
    expect(notificationTargets()).toEqual([[l2TokenA]]);
  });
});

describe('SipaBroadcaster tagging', () => {
  it('tags notifications from address keys, so no handshake log names the recipient', async () => {
    await createBroadcaster().broadcast(resolution(), [depositTokenA]);
    const [[, options]] = jest.mocked(EmbeddedWallet.create).mock.calls;
    const resolve = options?.pxe?.hooks?.resolveTaggingSecretStrategy;
    await expect(resolve?.({ recipient } as never)).resolves.toEqual({ type: 'address-derived' });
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

describe('SipaBroadcaster SIPA generations', () => {
  it('deploys and sweeps an address of an earlier factory through the subsidy of that factory', async () => {
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], '0x', 31337, true);
    await broadcaster.broadcast(resolution(oldFactory, oldImplementation), [depositTokenA]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(oldSubsidyA);
    expect(sweep.functionName).toBe('deployAndSweepForSubsidy');
    expect(manifestGenerations).toHaveBeenCalledWith(31337n, false);
  });

  it('sweeps a deployed address of an earlier factory through the subsidy of that factory', async () => {
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], '0x01', 31337, true);
    await broadcaster.broadcast(resolution(oldFactory, oldImplementation), [depositTokenA]);
    const [sweep] = subsidizedSweeps();
    expect(sweep.target).toEqual(oldSubsidyA);
    expect(sweep.functionName).toBe('sweepForSubsidy');
  });

  it('keeps the current generation on its own subsidy when the manifest lists an earlier one', async () => {
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], '0x', 31337, true);
    await broadcaster.broadcast(resolution(), [depositTokenA]);
    expect(subsidizedSweeps().map(sweep => sweep.target)).toEqual([subsidyA]);
    expect(manifestGenerations).not.toHaveBeenCalled();
  });

  it('deploys an earlier implementation of the same factory through the factory, without a subsidy', async () => {
    manifestGenerations.mockResolvedValue([
      { sipaFactory, depositImplementation: oldImplementation, depositSubsidies: [subsidyA] },
    ]);
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], '0x', 31337, true);
    const funded = resolution(sipaFactory, oldImplementation);
    await broadcaster.broadcast(funded, [depositTokenA]);
    const [operation] = operations();
    const decoded = decodeSipaSweepOperation({
      target: operation.target,
      payoutToken: operation.payoutToken,
      calldata: operation.calldata,
      condition: L1OperationCondition.immediate(),
    });
    expect(EthAddress.fromString(decoded!.sipa)).toEqual(funded.sipa);
    expect(EthAddress.fromString(decoded!.deploy!.factory)).toEqual(sipaFactory);
    expect(EthAddress.fromString(decoded!.deploy!.args.implementation)).toEqual(oldImplementation);
  });

  it('reads the manifest again when no generation matches, and remembers the match', async () => {
    manifestGenerations.mockImplementation((_chainId, refresh) => Promise.resolve(refresh ? [oldGeneration] : []));
    const broadcaster = createBroadcaster([], '0x01', 31337, true);
    const funded = resolution(oldFactory, oldImplementation);
    await broadcaster.broadcast(funded, [depositTokenA]);
    expect(manifestGenerations.mock.calls.map(([, refresh]) => refresh)).toEqual([false, true]);
    expect(subsidizedSweeps().map(sweep => sweep.target)).toEqual([oldSubsidyA]);

    // The match is kept, so the second broadcast reads the manifest only for the subsidies.
    await broadcaster.broadcast(funded, [depositTokenA]);
    expect(manifestGenerations.mock.calls.map(([, refresh]) => refresh)).toEqual([false, true, false]);
  });

  it('refuses an address that no known generation derives', async () => {
    const broadcaster = createBroadcaster([[depositTokenA, subsidyA]], '0x', 31337, true);
    const unknown = { ...resolution(), sipa: EthAddress.random() };
    await expect(broadcaster.broadcast(unknown, [depositTokenA])).rejects.toThrow('matches no known SIPA generation');
    expect(sendTx).not.toHaveBeenCalled();
  });

  it('takes the subsidy of an earlier portal from the manifest when the configured one serves a new portal', async () => {
    const newPortalSubsidy = EthAddress.random();
    SUBSIDIES.set(newPortalSubsidy.toString(), { SIPA_FACTORY: sipaFactory, TOKEN: depositTokenA, PORTAL: portalB });
    try {
      manifestGenerations.mockResolvedValue([
        { sipaFactory, depositImplementation: implementation, depositSubsidies: [subsidyA] },
      ]);
      const broadcaster = createBroadcaster([[depositTokenA, newPortalSubsidy]], '0x', 31337, true);
      await broadcaster.broadcast(resolution(), [depositTokenA]);
      expect(subsidizedSweeps().map(sweep => sweep.target)).toEqual([subsidyA]);

      const withoutManifest = createBroadcaster([[depositTokenA, newPortalSubsidy]], '0x');
      await expect(withoutManifest.broadcast(resolution(), [depositTokenA])).rejects.toThrow(
        `serve portals ${portalB}, not ${portalA}`,
      );
    } finally {
      SUBSIDIES.delete(newPortalSubsidy.toString());
    }
  });

  it('skips a candidate subsidy that reverts', async () => {
    const legacy = EthAddress.random();
    manifestGenerations.mockResolvedValue([{ ...oldGeneration, depositSubsidies: [legacy, oldSubsidyA] }]);
    const fallback = readContract.getMockImplementation()!;
    readContract.mockImplementation(args =>
      EthAddress.fromString(args.address).equals(legacy)
        ? Promise.reject(new ContractFunctionRevertedError({ abi: DepositSubsidyAbi, functionName: args.functionName }))
        : fallback(args),
    );
    const broadcaster = createBroadcaster([], '0x', 31337, true);
    await broadcaster.broadcast(resolution(oldFactory, oldImplementation), [depositTokenA]);
    expect(subsidizedSweeps().map(sweep => sweep.target)).toEqual([oldSubsidyA]);
  });
});
