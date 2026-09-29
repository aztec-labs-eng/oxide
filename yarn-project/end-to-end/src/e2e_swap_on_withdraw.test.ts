import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
  MockUniversalRouterAbi,
  MockUniversalRouterBytecode,
  SwapRoute,
  deployOperationExecutor,
  deploySwapEscrowFactory,
  encodeSwapEscrowDeploy,
  encodeWithdrawalBroadcast,
  predictSwapEscrowAddress,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1OperationPair } from '@oxide/oxide-client/broadcaster.js';
import { buildSwapOnWithdraw } from '@oxide/oxide-client/swap_on_withdraw.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { type Address, createPublicClient, getContract, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import {
  deploy,
  expectContractCode,
  expectNoContractCode,
  getL1PrivateKey,
  getL1RpcUrl,
  waitForL1,
} from './test_utils/l1/l1.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import {
  sdnFixtureUrl,
  startSdnFixtureServer,
  writeRelayerDeploymentEnvManifest,
} from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
// Both withdrawal tips are nonzero, like SWAP_TIP, so every deduction stage changes the amount — a tip that is
// dropped or applied at the wrong stage shows in the balance assertions. The relayer tip is the relayer's payout for
// the withdrawal and clears its gas-priced `minPayout` (about 37 DAI at the stubbed 2000 USD/ETH feed answer).
const WITHDRAWAL_RELAYER_TIP = 100n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
/** What the escrow receives once the withdrawal is processed on L1. */
const ESCROW_FUNDING = DEPOSIT_AMOUNT - WITHDRAWAL_RELAYER_TIP - PROVER_TIP;
/**
 * The relayer's DAI payout. Its profit check prices the deploy-and-execute tx at the stubbed 2000 USD/ETH feed
 * answer and anvil gas prices — a break-even of about 50 DAI — so 100 DAI clears `minPayout`.
 *
 * TODO(benesjan): This tip only exists because the deploy-and-swap is not atomic with withdrawal processing that funds
 * the escrow. To make it atomic (and drop this second tip), we need a withdraw-and-execute flow where processing
 * the withdrawal also runs the swap in the same tx.
 */
const SWAP_TIP = 100n * 10n ** 18n;
const USDT_RATE = 99n * 10n ** 16n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 18n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
/** Committed in the escrow address; never exercised here (the swap succeeds), so any address does. */
const RECOVERY_ACCOUNT = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);

describe('e2e_swap_on_withdraw', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'defers the broadcast swap while the escrow is unfunded and completes it through the stock relayer once the withdrawal lands',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);
      const publicClient = createPublicClient({
        chain: l1Client.chain,
        transport: http(readL1RpcUrl),
        ccipRead: false,
      });

      // The portal's TestERC20 plays DAI: the withdrawn asset, the escrow's swap input, and the relayer payout.
      const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      const dai = EthAddress.fromString(portal.token.address);
      const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;

      // The swap side: the USDT route is one hop through a pre-funded MockCurve3Pool. The router only serves the
      // ETH route, and USDC and WETH only mark that route's hops, so a bare router and plain addresses do.
      const usdt = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Mock USDT',
        'mUSDT',
        l1Client.account.address,
      ]);
      const usdc = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Mock USDC',
        'mUSDC',
        l1Client.account.address,
      ]);
      const weth = `0x${'ee'.repeat(20)}` as Address;
      const router = await deploy(l1Client, MockUniversalRouterAbi, MockUniversalRouterBytecode);
      const threePool = await deploy(l1Client, MockCurve3PoolAbi, MockCurve3PoolBytecode);
      const usdtContract = getContract({ address: usdt, abi: TestERC20Abi, client: l1Client });
      await waitForL1(l1Client, await usdtContract.write.mint([threePool, POOL_LIQUIDITY]));
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: threePool,
          abi: MockCurve3PoolAbi,
          functionName: 'setCoins',
          args: [dai.toString(), usdc, usdt],
        }),
      );
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: threePool,
          abi: MockCurve3PoolAbi,
          functionName: 'setRate',
          args: [usdt, USDT_RATE],
        }),
      );
      // The ETH/USD feed stub RollupSetup installs prices the escrow's ETH-route minOut (unused on the USDT route).
      const swapEscrowFactory = await deploySwapEscrowFactory(l1Client, publicClient, {
        dai: dai.toString(),
        usdc,
        usdt,
        weth,
        router,
        threePool,
        ethUsdFeed: rollupSetup.priceFeed.toString(),
      });

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-swap-withdrawal-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: portal.portal.address.toString() as Address,
        l2Token: portal.contract.address.toString(),
        rollupVersion: BigInt(rollupVersion),
        broadcaster: broadcaster.address.toString(),
      });
      const shutdownRelayer = new AbortController();
      const previousRelayerPrivateKey = process.env[relayerPrivateKeyEnvVar];
      let nodeHttpServer: AztecNodeRpcServer | undefined;
      let sdnServer: Server | undefined;
      let relayerError: unknown;
      let relayerPromise: Promise<void> | undefined;
      try {
        nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
        sdnServer = await startSdnFixtureServer();
        process.env[relayerPrivateKeyEnvVar] = relayerPrivateKey;
        await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
          portal: portal.portal.address.toString(),
          l2Token: portal.contract.address.toString(),
          rollupVersion: BigInt(rollupVersion),
          broadcaster: broadcaster.address.toString(),
          operationExecutor: executor,
          plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
          withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
          proverSubsidy: portal.proverSubsidyAddress.toString(),
        });

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          portal: EthAddress.fromString(portal.portal.address.toString()),
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          sdnUrl: sdnFixtureUrl(sdnServer),
          disableSubmission: false,
          // The production profit policy. The waiting mechanism under test depends on it: the unfunded escrow
          // quotes payout 0, below the gas-priced `minPayout` (the ETH/USD feed stub is installed by RollupSetup),
          // so the relayer defers instead of submitting a no-op.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 5_000,
          l1OperationsSubmission: {
            retryBackoffMs: 0,
            maxPendingAgeMs: 48 * 60 * 60_000,
          },
        };

        relayerPromise = runRelayer(relayerConfig, {
          shutdownSignal: shutdownRelayer.signal,
          teeSigner: portal.signer,
        }).catch(err => {
          relayerError = err;
        });

        logger.info('Alice deposits');
        const [alice] = accounts;
        const sharedSecretSalt = Fr.random();
        const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

        logger.info('Alice submits the withdraw + broadcast as one L2 tx');
        const swap = buildSwapOnWithdraw({
          broadcaster,
          swapEscrowFactory: EthAddress.fromString(swapEscrowFactory),
          dai,
          from: alice,
          plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress,
          amount: DEPOSIT_AMOUNT,
          withdrawalRelayerTip: WITHDRAWAL_RELAYER_TIP,
          proverTip: PROVER_TIP,
          route: SwapRoute.USDT,
          l1Recipient: BOB_L1_RECIPIENT,
          recoveryAccount: RECOVERY_ACCOUNT,
          relayerTip: SWAP_TIP,
        });

        // The RPC-free prediction must match the factory's CREATE2 rule exactly.
        const escrowArgs = {
          route: SwapRoute.USDT,
          recipient: BOB_L1_RECIPIENT.toString(),
          recoveryCommitment: deriveRecoveryCommitment(swap.recoverySalt, RECOVERY_ACCOUNT).toString(),
          relayerTip: SWAP_TIP,
          nonce: swap.nonce,
        };
        const escrow = swap.escrow.toString() as Address;
        expect(escrow.toLowerCase()).toBe(
          (await predictSwapEscrowAddress(publicClient, swapEscrowFactory, escrowArgs)).toLowerCase(),
        );

        const deployCalldata = Buffer.from(encodeSwapEscrowDeploy(escrowArgs).slice(2), 'hex');
        // The escrow only holds anything once the withdrawal that funds it settles.
        const swapCondition: L1OperationCondition = L1OperationCondition.balance(dai, swap.escrow);
        const swapOperation = {
          target: EthAddress.fromString(swapEscrowFactory),
          payoutToken: dai,
          calldata: deployCalldata,
          condition: swapCondition,
        };
        const withdrawalOperation = {
          target: portal.portal.address,
          payoutToken: dai,
          calldata: Buffer.from(encodeWithdrawalBroadcast().slice(2), 'hex'),
          condition: L1OperationCondition.messageInOutbox(),
        };
        const { receipt } = await portal
          .prebuiltOps(swap.operation)
          .submit(alice, [broadcastL1OperationPair(broadcaster, [withdrawalOperation, swapOperation])]);
        const operationId = computeL1OperationId(swapOperation);
        const withdrawalId = computeL1OperationId(withdrawalOperation, receipt.txHash);
        const discovered = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return await store.getPendingL1Operation(operationId);
          },
          'L1 operation discovery from the broadcast tx',
          120,
          1,
        );
        const withdrawal = (await store.getPendingL1Operation(withdrawalId))!;
        expect(withdrawal.l2TxHash).toBe(receipt.txHash.toString());
        expect(discovered.l2TxHash).toBe(withdrawal.l2TxHash);
        expect(withdrawal.status).toBe('waiting');
        expect(discovered.target.equals(EthAddress.fromString(swapEscrowFactory))).toBe(true);
        expect(discovered.payoutToken.equals(dai)).toBe(true);
        expect(discovered.calldata.equals(deployCalldata)).toBe(true);

        // The condition mechanism, end-to-end with the stock relayer. The escrow is empty until the withdrawal
        // settles, so the operation is held `waiting` and is never simulated: no quote, no retry budget spent,
        // no RPC cost per poll.
        expect(discovered.condition).toEqual(swapCondition);
        expect(discovered.status).toBe('waiting');
        await expect(store.listPendingL1Operations()).resolves.toHaveLength(0);
        await sleep(2 * relayerConfig.l1OperationsPollIntervalMs!);
        const stillWaiting = (await store.getPendingL1Operation(operationId))!;
        expect(stillWaiting.status).toBe('waiting');
        expect(stillWaiting.lastCheckedAt).toBeUndefined();
        expect(stillWaiting.lastReason).toBeUndefined();
        expect(stillWaiting.attempts).toBe(0);
        // Nothing was deployed and nothing moved: a waiting operation is a database row and no more.
        await expectNoContractCode(l1Client, escrow);
        expect(await portal.getPublicTokenBalance(swap.escrow)).toBe(0n);

        await rollupSetup.waitForReceiptProven(receipt);
        await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return (await store.getPendingL1Operation(withdrawalId))?.status === 'executed' ? true : undefined;
          },
          'automatic withdrawal completion through the OperationExecutor',
          180,
          1,
        );

        // The escrow is funded: the condition fires and the operation joins the quote loop.
        await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const row = await store.getPendingL1Operation(operationId);
            return row?.status === 'executed' ? true : undefined;
          },
          'swap completion through the OperationExecutor',
          180,
          1,
        );

        // The funded escrow swapped for Bob and paid the relayer key its DAI tip through the executor's sweep.
        const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
        expect((await usdtContract.read.balanceOf([BOB_L1_RECIPIENT.toString()])) as bigint).toBe(
          ((ESCROW_FUNDING - SWAP_TIP) * USDT_RATE) / 10n ** 18n,
        );
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(relayerAddress))).toBe(
          WITHDRAWAL_RELAYER_TIP + SWAP_TIP,
        );
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
        expect(await portal.getPublicTokenBalance(swap.escrow)).toBe(0n);
        await expectContractCode(l1Client, escrow);
        logger.info(`Swap executed; relayer ${relayerAddress} earned ${SWAP_TIP}`);
      } finally {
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
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});

function assertRelayerHealthy(error: unknown): void {
  if (error instanceof Error) {
    throw error;
  }
  if (error) {
    throw new Error('Relayer failed with a non-Error rejection');
  }
}
