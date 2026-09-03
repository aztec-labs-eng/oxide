// E2e of the disposable swap-on-withdraw feature: one L2 tx withdraws DAI (the portal's TestERC20) to a
// counterfactual `SwapEscrow` and broadcasts the `SwapEscrowFactory.deploy` L1 operation; a stock relayer running
// the production profit policy (`allowUnprofitable: false`) discovers it, defers it as `unprofitable` while the
// escrow is unfunded without consuming retry attempts, and completes the swap once `Pool.processWithdrawals`
// lands the funds — mock-USDT to the recipient, the DAI tip to the relayer.
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger, getPrivateKeyFromIndex } from '@aztec/end-to-end/fixtures/utils.js';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  MockUniversalRouterAbi,
  MockUniversalRouterBytecode,
  SwapRoute,
  deployOperationExecutor,
  deploySwapEscrowFactory,
  encodeSwapEscrowDeploy,
  predictSwapEscrowAddress,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { buildProcessWithdrawalRequest } from '@oxide/oxide-client/atlatl/index.js';
import { buildSwapOnWithdraw } from '@oxide/oxide-client/swap_on_withdraw.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Address, type Hex, createPublicClient, encodePacked, getContract, http, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
// Both withdrawal tips are nonzero, like SWAP_TIP, so every deduction stage changes the amount — a tip that is
// dropped or applied at the wrong stage shows in the balance assertions.
const PROCESSOR_TIP = 30n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
/** What the escrow receives once the withdrawal is processed on L1. */
const ESCROW_FUNDING = DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP;
/**
 * The relayer's DAI payout. Its profit check prices the deploy-and-execute tx at the stubbed 2000 USD/ETH feed
 * answer and anvil gas prices — a break-even of a few DAI — so 100 DAI clears `minPayout` with a wide margin.
 *
 * TODO(benesjan): This tip only exists because the deploy-and-swap is not atomic with withdrawal processing that funds
 * the escrow. To make it atomic (and drop this second tip), we need a withdraw-and-execute flow where processing
 * the withdrawal also runs the swap in the same tx.
 */
const SWAP_TIP = 100n * 10n ** 18n;
/** Mock-USDT units the router pays per 1e18 DAI in — off parity so a rate mixup shows in the amounts. */
const USDT_RATE = 99n * 10n ** 16n;
const ROUTER_LIQUIDITY = 1_000_000n * 10n ** 18n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
/** Committed in the escrow address; never exercised here (the swap succeeds), so any nonzero address does. */
const RECOVERY_ADDRESS = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);

describe('e2e_swap_on_withdraw', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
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
      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;

      // The swap side: mock-USDT out through a pre-funded MockUniversalRouter (USDC and WETH only mark the route's
      // intermediate hops, so plain addresses do for them).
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
      const usdtContract = getContract({ address: usdt, abi: TestERC20Abi, client: l1Client });
      await waitForL1(l1Client, await usdtContract.write.mint([router, ROUTER_LIQUIDITY]));
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: router,
          abi: MockUniversalRouterAbi,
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
        ethUsdFeed: rollupSetup.priceFeed.toString(),
      });

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-swap-withdrawal-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: portal.portal.address.toString() as Address,
        l2Token: AztecAddress.ZERO.toString(),
        rollupVersion: BigInt(rollupVersion),
        sipaBroadcaster: broadcaster.address.toString(),
      });
      const shutdownRelayer = new AbortController();
      const previousRelayerPrivateKey = process.env[relayerPrivateKeyEnvVar];
      let nodeHttpServer: AztecNodeRpcServer | undefined;
      let relayerError: unknown;
      let relayerPromise: Promise<void> | undefined;
      try {
        nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
        process.env[relayerPrivateKeyEnvVar] = relayerPrivateKey;
        await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
          portal: portal.portal.address.toString() as Address,
          rollupVersion: BigInt(rollupVersion),
          sipaBroadcaster: broadcaster.address.toString(),
          operationExecutor: executor,
        });

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          version: 'local',
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          resolverScope: 'all',
          resolverAllowlist: [],
          workerId: 'e2e-swap-withdrawal-relayer',
          leaseTtlMs: 30_000,
          depositPollIntervalMs: 10_000,
          disableSubmission: false,
          // The production profit policy. The waiting mechanism under test depends on it: the unfunded escrow
          // quotes payout 0, below the gas-priced `minPayout` (the ETH/USD feed stub is installed by RollupSetup),
          // so the relayer defers instead of submitting a no-op.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 5_000,
          l1OperationsSubmission: {
            retryBackoffMs: 0,
            maxRetries: 10,
          },
        };

        relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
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
          amount: DEPOSIT_AMOUNT,
          processorTip: PROCESSOR_TIP,
          proverTip: PROVER_TIP,
          route: SwapRoute.USDT,
          l1Recipient: BOB_L1_RECIPIENT,
          recoveryAddress: RECOVERY_ADDRESS,
          relayerTip: SWAP_TIP,
        });
        const { receipt } = await portal.prebuiltOps(swap.operation).submit(alice, [swap.broadcast]);

        // The RPC-free prediction must match the factory's CREATE2 rule exactly.
        const escrowArgs = {
          route: SwapRoute.USDT,
          recipient: BOB_L1_RECIPIENT.toString(),
          recoveryAddress: RECOVERY_ADDRESS.toString(),
          relayerTip: SWAP_TIP,
          nonce: swap.nonce,
        };
        const escrow = swap.escrow.toString() as Address;
        expect(escrow.toLowerCase()).toBe(
          (await predictSwapEscrowAddress(publicClient, swapEscrowFactory, escrowArgs)).toLowerCase(),
        );

        const deployCalldata = Buffer.from(encodeSwapEscrowDeploy(escrowArgs).slice(2), 'hex');
        const operationId = keccak256(
          encodePacked(
            ['address', 'address', 'bytes'],
            [swapEscrowFactory, dai.toString(), `0x${deployCalldata.toString('hex')}` as Hex],
          ),
        );
        const discovered = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return await store.getPendingL1Operation(operationId);
          },
          'L1 operation discovery from the broadcast tx',
          120,
          1,
        );
        expect(discovered.target.equals(EthAddress.fromString(swapEscrowFactory))).toBe(true);
        expect(discovered.payoutToken.equals(dai)).toBe(true);
        expect(discovered.calldata.equals(deployCalldata)).toBe(true);

        // The waiting mechanism, end-to-end with the stock relayer: while the withdrawal is in flight the factory's
        // balance gate makes the quote return payout 0, and the operation stays `pending`/`unprofitable` across
        // re-quotes with `attempts` untouched (deferrals must not consume the retry budget).
        const firstDefer = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const row = await store.getPendingL1Operation(operationId);
            return row?.lastReason === 'unprofitable' ? row : undefined;
          },
          'first unprofitable defer of the unfunded swap operation',
          120,
          1,
        );
        expect(firstDefer.status).toBe('pending');
        expect(firstDefer.attempts).toBe(0);
        const requoted = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const row = await store.getPendingL1Operation(operationId);
            return row?.lastCheckedAt && row.lastCheckedAt > firstDefer.lastCheckedAt! ? row : undefined;
          },
          'a re-quote of the still-unfunded swap operation',
          120,
          1,
        );
        expect(requoted.status).toBe('pending');
        expect(requoted.lastReason).toBe('unprofitable');
        expect(requoted.attempts).toBe(0);
        // Quoting is simulation-only: nothing was deployed and nothing moved.
        await expectNoContractCode(l1Client, escrow);
        expect(await portal.getPublicTokenBalance(swap.escrow)).toBe(0n);

        logger.info('Finalising the withdrawal on L1 through Pool.processWithdrawals');
        await rollupSetup.waitForReceiptProven(receipt);
        const archiveRoot = await rollupSetup.getArchiveRootForReceipt(receipt);
        const request = await buildProcessWithdrawalRequest(
          {
            portal: portal.portal,
            chain: rollupSetup.context.aztecNode,
            signer: portal.signer,
            l2Token: portal.contract.address,
          },
          { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0 },
        );
        await portal.pool.processWithdrawals(portal.portal.address, portal.withdrawalSubsidyManagerAddress, [request], {
          waitForReceipt: true,
        });
        expect(await portal.getPublicTokenBalance(swap.escrow)).toBe(ESCROW_FUNDING);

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
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(relayerAddress))).toBe(SWAP_TIP);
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
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});

async function writeRelayerDeploymentEnvManifest(
  deploymentEnvManifestPath: string,
  args: { portal: Address; rollupVersion: bigint; sipaBroadcaster: string; operationExecutor: Address },
): Promise<void> {
  await writeFile(
    deploymentEnvManifestPath,
    JSON.stringify(
      {
        schemaVersion: '3',
        shared: { accountRegistry: EthAddress.ZERO.toString(), sipaFactory: EthAddress.ZERO.toString() },
        versions: {
          local: {
            current: {
              version: 'local',
              portal: args.portal,
              l2Token: AztecAddress.ZERO.toString(),
              rollupVersion: String(args.rollupVersion),
              enclaveUrl: '',
              l2SipaBroadcaster: args.sipaBroadcaster,
              operationExecutor: args.operationExecutor,
              fpcFunder: EthAddress.ZERO.toString(),
            },
            history: [],
          },
        },
      },
      null,
      2,
    ),
  );
}

function getL1RpcUrl(rollupSetup: RollupSetup): string {
  const url = rollupSetup.context.config.l1RpcUrls?.[0];
  if (!url) {
    throw new Error('Rollup setup did not expose an L1 RPC URL');
  }
  return url;
}

function getL1PrivateKey(index: number): Hex {
  const privateKey = getPrivateKeyFromIndex(index);
  if (!privateKey) {
    throw new Error(`Could not derive Anvil private key at index ${index}`);
  }
  return `0x${privateKey.toString('hex')}` as Hex;
}

function assertRelayerHealthy(error: unknown): void {
  if (error instanceof Error) {
    throw error;
  }
  if (error) {
    throw new Error('Relayer failed with a non-Error rejection');
  }
}

async function deploy(
  l1Client: ExtendedViemWalletClient,
  abi: readonly unknown[],
  bytecode: Hex,
  args: readonly unknown[] = [],
): Promise<Address> {
  const { address } = await deployL1Contract(l1Client, abi, bytecode, args);
  return address.toString() as Address;
}

async function waitForL1(l1Client: ExtendedViemWalletClient, hash: Hex): Promise<void> {
  const receipt = await l1Client.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe('success');
}

async function expectContractCode(l1Client: ExtendedViemWalletClient, address: Address): Promise<void> {
  const code = await l1Client.getCode({ address });
  expect(code).toBeDefined();
  expect(code).not.toBe('0x');
}

async function expectNoContractCode(l1Client: ExtendedViemWalletClient, address: Address): Promise<void> {
  const code = await l1Client.getCode({ address });
  expect(code === undefined || code === '0x').toBe(true);
}
