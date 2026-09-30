import { AztecAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  MockAcrossSpokePoolAbi,
  MockAcrossSpokePoolBytecode,
  MockOperationAbi,
  MockOperationBytecode,
  MockPortalAbi,
  MockPortalBytecode,
  MockTokenMessengerV2Abi,
  MockTokenMessengerV2Bytecode,
  deployOperationExecutor,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import {
  DEFAULT_FLASHBOTS_BLOCK_RANGE,
  type RunConfig,
  type SqliteStateStore,
  openSqliteStateStore,
  runRelayer,
} from '@oxide/oxide-relayer';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  type Address,
  type Hex,
  concatHex,
  encodeFunctionData,
  getContract,
  numberToHex,
  pad,
  size,
  stringToHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { deploy, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import {
  assertRelayerHealthy,
  sdnFixtureUrl,
  startSdnFixtureServer,
  writeRelayerDeploymentEnvManifest,
} from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;
const L1_OPERATIONS_POLL_INTERVAL_MS = 5_000;
// Clears the gas-priced `minPayout` at the stubbed 2000 USD/ETH feed.
const REWARD = 100n * 10n ** 18n;
/** Listed in the SDN fixture the relayer downloads at startup. */
const SDN_LISTED_ADDRESS: Address = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96';
const CCTP_FORWARD_MAGIC = stringToHex('cctp-forward', { size: 24 });
const CCTP_FORWARD_HOOK_VERSION = '0x00000000';
const HYPERCORE_SPOT_DEX = '0xffffffff';
/** CCTP's domain for HyperEVM, where CCTPBridgeEscrow sends a HyperCore forward. */
const HYPEREVM_DOMAIN = 19;
/** CCTP's finality threshold for a fast transfer. */
const FAST_TRANSFER_FINALITY = 1000;
const ARBITRUM_CHAIN_ID = 42_161n;

describe('e2e_l1_operation_relayer_submission', () => {
  let rollupSetup: RollupSetup;
  let broadcaster: BroadcasterContract;
  let token: Address;
  let portal: Address;
  let executor: Address;
  let relayerAddress: Address;
  let store: SqliteStateStore;
  let dir: string;
  let sdnServer: Server | undefined;
  let nodeHttpServer: AztecNodeRpcServer | undefined;
  let relayerPromise: Promise<void> | undefined;
  let relayerError: unknown;
  const shutdownRelayer = new AbortController();
  const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
  const relayerPrivateKey = getL1PrivateKey(9);
  const previousRelayerPrivateKey = process.env[relayerPrivateKeyEnvVar];
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    const { l1Client, rollupVersion } = deployL1ContractsValues;
    const chainId = BigInt(l1Client.chain.id);

    ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));

    // L1 side: the payout token and the executor the relayer submits through.
    token = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
      'Oxide E2E USD',
      'oUSD',
      l1Client.account.address,
    ]);
    executor = (await deployOperationExecutor(l1Client)).toString() as Address;
    // The relayer reads its condition token list off the portal's underlying, the same way it does in production.
    portal = await deploy(l1Client, MockPortalAbi, MockPortalBytecode, [token, BigInt(rollupVersion)]);
    relayerAddress = privateKeyToAccount(relayerPrivateKey).address;

    dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-op-e2e-'));
    const statePath = path.join(dir, 'state.sqlite');
    const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
    store = await openSqliteStateStore(statePath, {
      chainId,
      portal,
      l2Token: AztecAddress.ZERO.toString(),
      rollupVersion: BigInt(rollupVersion),
      broadcaster: broadcaster.address.toString(),
    });
    nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
    sdnServer = await startSdnFixtureServer();
    process.env[relayerPrivateKeyEnvVar] = relayerPrivateKey;
    await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
      portal,
      rollupVersion: BigInt(rollupVersion),
      broadcaster: broadcaster.address.toString(),
      operationExecutor: executor,
    });

    const relayerConfig: RunConfig = {
      deploymentEnvManifestUrl: deploymentEnvManifestPath,
      portal: EthAddress.fromString(portal),
      readL1RpcUrl: getL1RpcUrl(rollupSetup),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      aztecNodeUrl: nodeHttpServer.url,
      modes: ['l1-operations'],
      signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
      state: { backend: 'sqlite', sqlitePath: statePath },
      sdnUrl: sdnFixtureUrl(sdnServer),
      disableSubmission: false,
      allowUnprofitable: false,
      l1OperationsPollIntervalMs: L1_OPERATIONS_POLL_INTERVAL_MS,
      // No executor override: the relayer defaults to the manifest entry's operationExecutor.
      l1OperationsSubmission: {
        retryBackoffMs: 0,
        maxRetries: 10,
      },
    };

    relayerPromise = runRelayer(relayerConfig, {
      shutdownSignal: shutdownRelayer.signal,
      // Real TeeSigner is needed only for withdrawals so we just pass in a mock.
      teeSigner: LocalTeeSigner.random({
        l1Portal: EthAddress.fromString(portal),
        l1ChainId: chainId,
        l2Portal: AztecAddress.ZERO,
        rollupVersion: BigInt(rollupVersion),
      }),
    }).catch(err => {
      relayerError = err;
    });
  }, TIMEOUT);

  afterAll(async () => {
    shutdownRelayer.abort();
    await relayerPromise;
    if (previousRelayerPrivateKey === undefined) {
      delete process.env[relayerPrivateKeyEnvVar];
    } else {
      process.env[relayerPrivateKeyEnvVar] = previousRelayerPrivateKey;
    }
    if (nodeHttpServer) {
      await stopAztecNodeRpcServer(nodeHttpServer);
    }
    sdnServer?.close();
    await store?.close();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
    await rollupSetup?.teardown();
  });

  /** A target that pays `reward` of `payoutToken`, funded with it. */
  async function deployOperation(payoutToken: Address = token, reward: bigint = REWARD): Promise<Address> {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    const operation = await deploy(l1Client, MockOperationAbi, MockOperationBytecode, [payoutToken, reward]);
    const tokenContract = getContract({ address: payoutToken, abi: TestERC20Abi, client: l1Client });
    await waitForL1(l1Client, await tokenContract.write.mint([operation, reward]));
    return operation;
  }

  /** Broadcasts `(target, payoutToken, calldata, condition)` on L2 and returns the operation's content hash. */
  async function broadcast(
    target: Address,
    calldata: Buffer,
    condition: L1OperationCondition = L1OperationCondition.immediate(),
    payoutToken: Address = token,
  ): Promise<Hex> {
    const { accounts } = rollupSetup.context;
    const operation = {
      target: EthAddress.fromString(target),
      payoutToken: EthAddress.fromString(payoutToken),
      calldata,
      condition,
    };
    const { receipt } = await broadcastL1Operation(broadcaster, operation).send({ from: accounts[0] });
    logger.info(`L1 operation broadcast mined in L2 block ${receipt.blockNumber} (${receipt.txHash})`);
    return computeL1OperationId(operation);
  }

  /**
   * Waits for the relayer to settle the operation with `status`. The relayer discovers from the pending (unproven)
   * chain — no prover node runs in this setup, so the proven tip never advances — and can run the full
   * discover -> quote -> execute loop before the sender's own receipt poll resolves, so the row may already be
   * past `pending` by the first check.
   */
  async function waitForStatus(operationId: Hex, status: string): Promise<void> {
    await retryUntil(
      async () => {
        assertRelayerHealthy(relayerError);
        const current = await store.getPendingL1Operation(operationId);
        return current?.status === status ? true : undefined;
      },
      `L1 operation ${operationId} reaching status ${status}`,
      180,
      1,
    );
  }

  function readExecuted(operation: Address): Promise<boolean> {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    return getContract({ address: operation, abi: MockOperationAbi, client: l1Client }).read.executed();
  }

  it(
    'discovers a broadcast L1 operation from the pending chain and executes it through the OperationExecutor',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const operation = await deployOperation();
      const runCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
        'hex',
      );
      const operationId = await broadcast(operation, runCalldata);

      const discovered = await retryUntil(
        async () => {
          assertRelayerHealthy(relayerError);
          return await store.getPendingL1Operation(operationId);
        },
        'L1 operation discovery from the broadcast tx',
        120,
        1,
      );
      expect(discovered.target.equals(EthAddress.fromString(operation))).toBe(true);
      expect(discovered.payoutToken.equals(EthAddress.fromString(token))).toBe(true);
      expect(discovered.calldata.equals(runCalldata)).toBe(true);

      await waitForStatus(operationId, 'executed');

      const tokenContract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
      expect(await tokenContract.read.balanceOf([relayerAddress])).toBe(REWARD);
      expect(await tokenContract.read.balanceOf([executor])).toBe(0n);
      expect(await tokenContract.read.balanceOf([operation])).toBe(0n);
      expect(await readExecuted(operation)).toBe(true);
      logger.info(`L1 operation executed; relayer ${relayerAddress} earned ${REWARD}`);
    },
    TIMEOUT,
  );

  it(
    'holds a balance-condition operation until its recipient is funded, then executes it',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      // An operation target that is not funded yet: its `run` pays out only once the reward reaches it.
      const operation = await deploy(l1Client, MockOperationAbi, MockOperationBytecode, [token, REWARD]);
      const runCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
        'hex',
      );
      const operationId = await broadcast(
        operation,
        runCalldata,
        L1OperationCondition.balance(EthAddress.fromString(token), EthAddress.fromString(operation)),
      );

      const discovered = await retryUntil(
        async () => {
          assertRelayerHealthy(relayerError);
          return await store.getPendingL1Operation(operationId);
        },
        'balance-condition L1 operation discovery',
        120,
        1,
      );
      // Held without a quote: no simulation, no retry budget spent, however many polls go by.
      expect(discovered.status).toBe('waiting');
      await sleep(2 * L1_OPERATIONS_POLL_INTERVAL_MS);
      const stillWaiting = (await store.getPendingL1Operation(operationId))!;
      expect(stillWaiting.status).toBe('waiting');
      expect(stillWaiting.lastCheckedAt).toBeUndefined();
      expect(stillWaiting.attempts).toBe(0);
      expect(await readExecuted(operation)).toBe(false);

      // The transfer the condition names: the relayer ingests it and the operation joins the quote loop.
      const tokenContract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
      await waitForL1(l1Client, await tokenContract.write.mint([operation, REWARD]));

      await waitForStatus(operationId, 'executed');
      expect(await readExecuted(operation)).toBe(true);
      expect(await tokenContract.read.balanceOf([operation])).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'never stores an operation waiting on a token the relayer does not watch',
    async () => {
      const runCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
        'hex',
      );
      const unwatched = await deployOperation();
      const skippedId = await broadcast(
        unwatched,
        runCalldata,
        L1OperationCondition.balance(EthAddress.random(), EthAddress.fromString(unwatched)),
      );

      // A later broadcast the relayer does execute. Reaching it proves the syncer read past the skipped one, so
      // the absent row below is a decision and not a race with discovery.
      const watched = await deployOperation();
      await waitForStatus(await broadcast(watched, runCalldata), 'executed');

      await expect(store.getPendingL1Operation(skippedId)).resolves.toBeUndefined();
      expect(await readExecuted(unwatched)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'never relays an operation that pays in a token the relayer cannot price',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      // Anyone can deploy and mint a token. The relayer prices every payout as the portal underlying, so this payout
      // clears the minimum by its raw amount and has no value.
      const worthless = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Worthless',
        'WRTH',
        l1Client.account.address,
      ]);
      const worthlessOperation = await deployOperation(worthless);
      const runCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
        'hex',
      );
      const nonceBefore = await l1Client.getTransactionCount({ address: relayerAddress });
      const skippedId = await broadcast(worthlessOperation, runCalldata, L1OperationCondition.immediate(), worthless);

      // A later broadcast the relayer does execute. Reaching it proves the syncer read past the worthless one, so
      // the absent row below is a decision and not a race with discovery.
      const sentinel = await deployOperation();
      await waitForStatus(await broadcast(sentinel, runCalldata), 'executed');

      await expect(store.getPendingL1Operation(skippedId)).resolves.toBeUndefined();
      expect(await readExecuted(worthlessOperation)).toBe(false);
      const worthlessContract = getContract({ address: worthless, abi: TestERC20Abi, client: l1Client });
      expect(await worthlessContract.read.balanceOf([relayerAddress])).toBe(0n);
      // The sentinel is the only transaction the relayer paid gas for.
      expect(await l1Client.getTransactionCount({ address: relayerAddress })).toBe(nonceBefore + 1);
    },
    TIMEOUT,
  );

  it(
    'defers an operation whose payout does not cover its gas',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      // One base unit of the underlying is below the gas-priced `minPayout` at any non-zero gas price.
      const operation = await deployOperation(token, 1n);
      const nonceBefore = await l1Client.getTransactionCount({ address: relayerAddress });
      const runCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
        'hex',
      );
      const operationId = await broadcast(operation, runCalldata);

      const held = await retryUntil(
        async () => {
          assertRelayerHealthy(relayerError);
          const current = await store.getPendingL1Operation(operationId);
          return current?.lastReason === 'unprofitable' ? current : undefined;
        },
        'L1 operation priced below its minimum payout',
        180,
        1,
      );

      // Deferred, not dropped: the operation stays pending until a lower gas price makes it pay for itself.
      expect(held.status).toBe('pending');
      expect(await readExecuted(operation)).toBe(false);
      expect(await l1Client.getTransactionCount({ address: relayerAddress })).toBe(nonceBefore);
    },
    TIMEOUT,
  );

  it(
    'blocks an operation whose target is listed',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      // The screen runs on the simulated execution, so the listed target must be an operation that executes: the
      // runtime of a freshly deployed one is relocated to the listed address (immutables travel with the code) and
      // funded like any other.
      const operation = await deployOperation();
      await l1Client.request({
        method: 'anvil_setCode' as never,
        params: [SDN_LISTED_ADDRESS, await l1Client.getCode({ address: operation })] as never,
      });
      const tokenContract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
      await waitForL1(l1Client, await tokenContract.write.mint([SDN_LISTED_ADDRESS, REWARD]));
      const nonceBefore = await l1Client.getTransactionCount({ address: relayerAddress });
      const runCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
        'hex',
      );
      const operationId = await broadcast(SDN_LISTED_ADDRESS, runCalldata);

      await waitForStatus(operationId, 'blocked');

      expect(await readExecuted(SDN_LISTED_ADDRESS)).toBe(false);
      expect(await l1Client.getTransactionCount({ address: relayerAddress })).toBe(nonceBefore);
    },
    TIMEOUT,
  );

  it(
    'blocks an operation whose simulated execution pays a listed recipient',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const operation = await deployOperation();
      const nonceBefore = await l1Client.getTransactionCount({ address: relayerAddress });
      const runAndPayCalldata = Buffer.from(
        encodeFunctionData({ abi: MockOperationAbi, functionName: 'runAndPay', args: [SDN_LISTED_ADDRESS] }).slice(2),
        'hex',
      );
      const operationId = await broadcast(operation, runAndPayCalldata);

      await waitForStatus(operationId, 'blocked');

      expect(await readExecuted(operation)).toBe(false);
      expect(await l1Client.getTransactionCount({ address: relayerAddress })).toBe(nonceBefore);
    },
    TIMEOUT,
  );

  it(
    'blocks a CCTP forward that credits a listed HyperCore recipient',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const forwarder = pad(`0x${'cf'.repeat(20)}`);
      const hookData = forwardHook(concatHex([SDN_LISTED_ADDRESS, HYPERCORE_SPOT_DEX]));
      const tokenMessenger = await deploy(l1Client, MockTokenMessengerV2Abi, MockTokenMessengerV2Bytecode);
      const nonceBefore = await l1Client.getTransactionCount({ address: relayerAddress });
      const burnCalldata = encodeFunctionData({
        abi: MockTokenMessengerV2Abi,
        functionName: 'depositForBurnWithHook',
        args: [0n, HYPEREVM_DOMAIN, forwarder, token, pad('0x'), 0n, FAST_TRANSFER_FINALITY, hookData],
      });
      const operationId = await broadcast(tokenMessenger, Buffer.from(burnCalldata.slice(2), 'hex'));

      await waitForStatus(operationId, 'blocked');

      const burnCount = getContract({ address: tokenMessenger, abi: MockTokenMessengerV2Abi, client: l1Client }).read
        .burnCount;
      expect(await burnCount()).toBe(0n);
      expect(await l1Client.getTransactionCount({ address: relayerAddress })).toBe(nonceBefore);
    },
    TIMEOUT,
  );

  it(
    'blocks an Across deposit to a listed recipient',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const spokePool = await deploy(l1Client, MockAcrossSpokePoolAbi, MockAcrossSpokePoolBytecode);
      const nonceBefore = await l1Client.getTransactionCount({ address: relayerAddress });
      const depositCalldata = encodeFunctionData({
        abi: MockAcrossSpokePoolAbi,
        functionName: 'depositV3Now',
        args: [
          spokePool,
          SDN_LISTED_ADDRESS,
          token,
          token,
          0n, // inputAmount
          0n, // outputAmount
          ARBITRUM_CHAIN_ID,
          pad('0x', { size: 20 }), // exclusiveRelayer
          0, // fillDeadlineOffset
          0, // exclusivityParameter
          '0x', // message
        ],
      });
      const operationId = await broadcast(spokePool, Buffer.from(depositCalldata.slice(2), 'hex'));

      await waitForStatus(operationId, 'blocked');

      const depositCount = getContract({ address: spokePool, abi: MockAcrossSpokePoolAbi, client: l1Client }).read
        .depositCount;
      expect(await depositCount()).toBe(0n);
      expect(await l1Client.getTransactionCount({ address: relayerAddress })).toBe(nonceBefore);
    },
    TIMEOUT,
  );
});

function forwardHook(data: Hex): Hex {
  return concatHex([CCTP_FORWARD_MAGIC, CCTP_FORWARD_HOOK_VERSION, numberToHex(size(data), { size: 4 }), data]);
}
