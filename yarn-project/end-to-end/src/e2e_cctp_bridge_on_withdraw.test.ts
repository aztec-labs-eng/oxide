import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec-foundation/l1-artifacts/TestERC20Bytecode';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';

import {
  CctpFinality,
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
  MockTokenMessengerV2Abi,
  MockTokenMessengerV2Bytecode,
  deployCctpBridgeEscrowFactory,
  deployOperationExecutor,
  encodeWithdrawalBroadcast,
  findEscrowExecutionTx,
  predictCctpBridgeEscrowAddress,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1OperationPair } from '@oxide/oxide-client/broadcaster.js';
import {
  CCTP_FORWARDING_EVM_DOMAINS,
  buildCctpBridgeOnWithdraw,
  cctpEvmDestination,
} from '@oxide/oxide-client/withdraw_escrows/cctp_bridge.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, createPublicClient, getContract, http, pad } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  deploy,
  expectContractCode,
  expectNoContractCode,
  getL1PrivateKey,
  getL1RpcUrl,
  waitForL1,
} from './test_utils/l1/l1.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;
const L1_OPERATIONS_POLL_INTERVAL_MS = 5_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
// Nonzero tips, so a tip dropped or applied at the wrong stage shows in the balances.
const WITHDRAWAL_RELAYER_TIP = 30n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
const ESCROW_FUNDING = DEPOSIT_AMOUNT - WITHDRAWAL_RELAYER_TIP - PROVER_TIP;
/** Well above the relayer's gas break-even of a few DAI, so it clears `minPayout`. */
const BRIDGE_TIP = 100n * 10n ** 18n;
/** 0.995 USDC (6 decimals) per DAI wad, above the 1% swap floor. */
const USDC_RATE = 995n * 10n ** 3n;
const BURN_AMOUNT = ((ESCROW_FUNDING - BRIDGE_TIP) * USDC_RATE) / 10n ** 18n;
const MAX_FEE = 200_000n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const RECOVERY_ACCOUNT = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);

describe('e2e_cctp_bridge_on_withdraw', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'defers the broadcast bridge while the escrow is unfunded and burns it through the stock relayer once the withdrawal lands',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client } = deployL1ContractsValues;
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKey = getL1PrivateKey(9);
      const publicClient = createPublicClient({
        chain: l1Client.chain,
        transport: http(readL1RpcUrl),
        ccipRead: false,
      });

      // The portal's TestERC20 plays DAI.
      const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      const dai = EthAddress.fromString(portal.token.address);
      const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;

      const usdc = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Mock USDC',
        'mUSDC',
        l1Client.account.address,
      ]);
      const usdt = `0x${'dd'.repeat(20)}` as Address;
      // Only the HyperCore route uses the forwarder, so a placeholder does.
      const hyperEvmCctpForwarder = `0x${'cf'.repeat(20)}` as Address;
      const threePool = await deploy(l1Client, MockCurve3PoolAbi, MockCurve3PoolBytecode);
      const tokenMessenger = await deploy(l1Client, MockTokenMessengerV2Abi, MockTokenMessengerV2Bytecode);
      const usdcContract = getContract({ address: usdc, abi: TestERC20Abi, client: l1Client });
      await waitForL1(l1Client, await usdcContract.write.mint([threePool, POOL_LIQUIDITY]));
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
          args: [usdc, USDC_RATE],
        }),
      );
      const cctpBridgeEscrowFactory = await deployCctpBridgeEscrowFactory(l1Client, publicClient, {
        dai: dai.toString(),
        usdc,
        threePool,
        tokenMessenger,
        hyperEvmCctpForwarder,
      });

      const relayer = await RelayerHarness.start({
        rollupSetup,
        tempDirPrefix: 'oxide-relayer-cctp-bridge-withdrawal-e2e-',
        relayerPrivateKey,
        teeSigner: portal.signer,
        deployment: relayerDeploymentFor(portal, rollupSetup, {
          broadcaster: broadcaster.address.toString(),
          operationExecutor: executor,
        }),
        config: {
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_RELAYER_PRIVATE_KEY' },
          disableSubmission: false,
          // An unfunded escrow quotes payout 0, below `minPayout`, so the relayer defers instead of submitting a no-op.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: L1_OPERATIONS_POLL_INTERVAL_MS,
          l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
        },
      });
      try {
        logger.info('Alice deposits');
        const [alice] = accounts;
        const sharedSecretSalt = Fr.random();
        const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

        logger.info('Alice submits the withdraw + broadcast as one L2 tx');
        const bridge = buildCctpBridgeOnWithdraw({
          broadcaster,
          cctpBridgeEscrowFactory: EthAddress.fromString(cctpBridgeEscrowFactory),
          dai,
          from: alice,
          plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress,
          amount: DEPOSIT_AMOUNT,
          withdrawalRelayerTip: WITHDRAWAL_RELAYER_TIP,
          proverTip: PROVER_TIP,
          fpcFundingCut: await portal.portal.getFpcFundingCut(),
          destination: cctpEvmDestination('base'),
          recipient: BOB_L1_RECIPIENT,
          minFinalityThreshold: CctpFinality.Fast,
          maxFee: MAX_FEE,
          recoveryAccount: RECOVERY_ACCOUNT,
          relayerTip: BRIDGE_TIP,
        });

        const escrow = bridge.escrow.toString() as Address;
        expect(escrow.toLowerCase()).toBe(
          (
            await predictCctpBridgeEscrowAddress(publicClient, cctpBridgeEscrowFactory, bridge.escrowArgs)
          ).toLowerCase(),
        );

        const bridgeOperation = bridge.l1Operation;
        const withdrawalOperation = {
          target: portal.portal.address,
          payoutToken: dai,
          calldata: Buffer.from(encodeWithdrawalBroadcast().slice(2), 'hex'),
          condition: L1OperationCondition.messageInOutbox(),
        };
        const { receipt } = await portal
          .prebuiltOps(bridge.operation)
          .submit(alice, [broadcastL1OperationPair(broadcaster, [withdrawalOperation, bridgeOperation])]);
        const operationId = computeL1OperationId(bridgeOperation);
        const withdrawalId = computeL1OperationId(withdrawalOperation, receipt.txHash);
        const discovered = await retryUntil(
          async () => {
            relayer.assertHealthy();
            return await relayer.store.getPendingL1Operation(operationId);
          },
          'L1 operation discovery from the broadcast tx',
          120,
          1,
        );
        const withdrawal = (await relayer.store.getPendingL1Operation(withdrawalId))!;
        expect(withdrawal.l2TxHash).toBe(receipt.txHash.toString());
        expect(discovered.l2TxHash).toBe(withdrawal.l2TxHash);
        expect(withdrawal.status).toBe('waiting');
        expect(discovered.target.equals(EthAddress.fromString(cctpBridgeEscrowFactory))).toBe(true);
        expect(discovered.payoutToken.equals(dai)).toBe(true);
        expect(discovered.calldata.equals(bridgeOperation.calldata)).toBe(true);

        // The escrow is empty until the withdrawal settles, so the relayer holds the operation without simulating it.
        expect(discovered.condition).toEqual(bridgeOperation.condition);
        expect(discovered.status).toBe('waiting');
        await expect(relayer.store.listPendingL1Operations()).resolves.toHaveLength(0);
        await sleep(2 * L1_OPERATIONS_POLL_INTERVAL_MS);
        const stillWaiting = (await relayer.store.getPendingL1Operation(operationId))!;
        expect(stillWaiting.status).toBe('waiting');
        expect(stillWaiting.lastCheckedAt).toBeUndefined();
        expect(stillWaiting.lastReason).toBeUndefined();
        expect(stillWaiting.attempts).toBe(0);
        await expectNoContractCode(l1Client, escrow);
        expect(await portal.getPublicTokenBalance(bridge.escrow)).toBe(0n);
        await expect(findEscrowExecutionTx(publicClient, cctpBridgeEscrowFactory, escrow, 0n)).resolves.toBeUndefined();

        await rollupSetup.waitForReceiptProven(receipt);
        await retryUntil(
          async () => {
            relayer.assertHealthy();
            return (await relayer.store.getPendingL1Operation(withdrawalId))?.status === 'executed' ? true : undefined;
          },
          'automatic withdrawal completion through the OperationExecutor',
          180,
          1,
        );

        await retryUntil(
          async () => {
            relayer.assertHealthy();
            const row = await relayer.store.getPendingL1Operation(operationId);
            return row?.status === 'executed' ? true : undefined;
          },
          'bridge completion through the OperationExecutor',
          180,
          1,
        );

        const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
        const burn = await publicClient.readContract({
          address: tokenMessenger,
          abi: MockTokenMessengerV2Abi,
          functionName: 'lastBurn',
        });
        expect(burn.sender.toLowerCase()).toBe(escrow.toLowerCase());
        expect(burn.amount).toBe(BURN_AMOUNT);
        expect(burn.burnToken.toLowerCase()).toBe(usdc.toLowerCase());
        expect(burn.destinationDomain).toBe(CCTP_FORWARDING_EVM_DOMAINS.base);
        expect(burn.mintRecipient).toBe(pad(BOB_L1_RECIPIENT.toString() as Address).toLowerCase());
        expect(burn.destinationCaller).toBe(pad('0x', { size: 32 }));
        expect(burn.maxFee).toBe(MAX_FEE);
        expect(burn.minFinalityThreshold).toBe(CctpFinality.Fast);
        expect((await usdcContract.read.balanceOf([tokenMessenger])) as bigint).toBe(BURN_AMOUNT);
        expect((await usdcContract.read.balanceOf([escrow])) as bigint).toBe(0n);
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(relayerAddress))).toBe(
          WITHDRAWAL_RELAYER_TIP + BRIDGE_TIP,
        );
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
        expect(await portal.getPublicTokenBalance(bridge.escrow)).toBe(0n);
        await expectContractCode(l1Client, escrow);
        const executionTx = await findEscrowExecutionTx(publicClient, cctpBridgeEscrowFactory, escrow, 0n);
        const executionReceipt = await publicClient.getTransactionReceipt({ hash: executionTx! });
        expect(executionReceipt.from.toLowerCase()).toBe(relayerAddress.toLowerCase());
        logger.info(`Bridge burned; relayer ${relayerAddress} earned ${BRIDGE_TIP}`);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );
});
