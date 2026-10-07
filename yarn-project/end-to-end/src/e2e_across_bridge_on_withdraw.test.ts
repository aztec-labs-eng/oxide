import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec-foundation/l1-artifacts/TestERC20Bytecode';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';

import {
  ACROSS_INPUT_TOKEN_DECIMALS,
  AcrossBridgeEscrowAbi,
  MockAcrossSpokePoolAbi,
  MockAcrossSpokePoolBytecode,
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
  deployAcrossBridgeEscrowFactory,
  deployOperationExecutor,
  encodeWithdrawalBroadcast,
  findEscrowExecutionTx,
  predictAcrossBridgeEscrowAddress,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1OperationPair } from '@oxide/oxide-client/broadcaster.js';
import {
  ACROSS_EVM_DESTINATIONS,
  type AcrossBridgeRoute,
  buildAcrossBridgeOnWithdraw,
} from '@oxide/oxide-client/withdraw_escrows/across_bridge.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, createPublicClient, getContract, http } from 'viem';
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
/** 0.995 USDT (6 decimals) per DAI wad, above the 1% swap floor. */
const USDT_RATE = 995n * 10n ** 3n;
const DEPOSIT_AMOUNT_USDT = ((ESCROW_FUNDING - BRIDGE_TIP) * USDT_RATE) / 10n ** 18n;
const ACROSS_FEE = 200_000n;
const ARBITRUM_CHAIN_ID = ACROSS_EVM_DESTINATIONS.USDT.arbitrum.chainId;
const ARBITRUM_USDT = EthAddress.fromString(ACROSS_EVM_DESTINATIONS.USDT.arbitrum.address);
const ARBITRUM_USDT_DECIMALS = ACROSS_EVM_DESTINATIONS.USDT.arbitrum.decimals;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const RECOVERY_ACCOUNT = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);

describe('e2e_across_bridge_on_withdraw', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'defers the broadcast bridge while the escrow is unfunded and deposits it on Across through the stock relayer once the withdrawal lands',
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

      const usdt = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Mock USDT',
        'mUSDT',
        l1Client.account.address,
      ]);
      // The escrow deposits USDT, so a placeholder stands in for USDC.
      const usdc = `0x${'cc'.repeat(20)}` as Address;
      const threePool = await deploy(l1Client, MockCurve3PoolAbi, MockCurve3PoolBytecode);
      const spokePool = await deploy(l1Client, MockAcrossSpokePoolAbi, MockAcrossSpokePoolBytecode);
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
      const acrossBridgeEscrowFactory = await deployAcrossBridgeEscrowFactory(l1Client, publicClient, {
        dai: dai.toString(),
        usdc,
        usdt,
        threePool,
        spokePool,
      });
      const route: AcrossBridgeRoute = {
        acrossInputToken: EthAddress.fromString(usdt),
        destinationChainId: ARBITRUM_CHAIN_ID,
        acrossOutputToken: ARBITRUM_USDT,
        acrossOutputTokenDecimals: ARBITRUM_USDT_DECIMALS,
      };

      const relayer = await RelayerHarness.start({
        rollupSetup,
        tempDirPrefix: 'oxide-relayer-across-bridge-withdrawal-e2e-',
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
        const bridge = buildAcrossBridgeOnWithdraw({
          broadcaster,
          acrossBridgeEscrowFactory: EthAddress.fromString(acrossBridgeEscrowFactory),
          dai,
          from: alice,
          plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress,
          amount: DEPOSIT_AMOUNT,
          withdrawalRelayerTip: WITHDRAWAL_RELAYER_TIP,
          proverTip: PROVER_TIP,
          fpcFundingCut: await portal.portal.getFpcFundingCut(),
          route,
          recipient: BOB_L1_RECIPIENT,
          acrossFee: ACROSS_FEE,
          recoveryAccount: RECOVERY_ACCOUNT,
          relayerTip: BRIDGE_TIP,
        });

        const escrow = bridge.escrow.toString() as Address;
        expect(escrow.toLowerCase()).toBe(
          (
            await predictAcrossBridgeEscrowAddress(publicClient, acrossBridgeEscrowFactory, bridge.escrowArgs)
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
        expect(discovered.target.equals(EthAddress.fromString(acrossBridgeEscrowFactory))).toBe(true);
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
        await expect(
          findEscrowExecutionTx(publicClient, acrossBridgeEscrowFactory, escrow, 0n),
        ).resolves.toBeUndefined();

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
        const deposit = await publicClient.readContract({
          address: spokePool,
          abi: MockAcrossSpokePoolAbi,
          functionName: 'lastDeposit',
        });
        expect(deposit.sender.toLowerCase()).toBe(escrow.toLowerCase());
        expect(deposit.depositor.toLowerCase()).toBe(escrow.toLowerCase());
        expect(deposit.recipient.toLowerCase()).toBe(BOB_L1_RECIPIENT.toString().toLowerCase());
        expect(deposit.inputToken.toLowerCase()).toBe(usdt.toLowerCase());
        expect(deposit.outputToken.toLowerCase()).toBe(ARBITRUM_USDT.toString().toLowerCase());
        expect(deposit.inputAmount).toBe(DEPOSIT_AMOUNT_USDT);
        expect(deposit.outputAmount).toBe(DEPOSIT_AMOUNT_USDT - ACROSS_FEE);
        expect(deposit.destinationChainId).toBe(ARBITRUM_CHAIN_ID);
        expect((await usdtContract.read.balanceOf([spokePool])) as bigint).toBe(DEPOSIT_AMOUNT_USDT);
        expect((await usdtContract.read.balanceOf([escrow])) as bigint).toBe(0n);
        expect(
          await publicClient.readContract({
            address: escrow,
            abi: AcrossBridgeEscrowAbi,
            functionName: 'ACROSS_INPUT_TOKEN_DECIMALS',
          }),
        ).toBe(ACROSS_INPUT_TOKEN_DECIMALS);
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(relayerAddress))).toBe(
          WITHDRAWAL_RELAYER_TIP + BRIDGE_TIP,
        );
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
        expect(await portal.getPublicTokenBalance(bridge.escrow)).toBe(0n);
        await expectContractCode(l1Client, escrow);
        const executionTx = await findEscrowExecutionTx(publicClient, acrossBridgeEscrowFactory, escrow, 0n);
        const executionReceipt = await publicClient.getTransactionReceipt({ hash: executionTx! });
        expect(executionReceipt.from.toLowerCase()).toBe(relayerAddress.toLowerCase());
        logger.info(`Bridge deposited; relayer ${relayerAddress} earned ${BRIDGE_TIP}`);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );
});
