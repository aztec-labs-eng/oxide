import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';

import {
  MAX_DAI_FOR_GAS,
  MintableTokenAbi,
  MintableTokenBytecode,
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
  MockUniswapV2PairAbi,
  MockUniswapV2PairBytecode,
  MockUniversalRouterAbi,
  MockUniversalRouterBytecode,
  MockWETH9Abi,
  MockWETH9Bytecode,
  SwapEscrowAbi,
  SwapEscrowFactoryAbi,
  SwapRoute,
  deploySwapEscrowFactory,
  encodeSwapEscrowDeploy,
  encodeWithdrawalBroadcast,
  predictSwapEscrowAddress,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1OperationPair } from '@oxide/oxide-client/broadcaster.js';
import {
  type SwapOnWithdrawArgs,
  assertSwapEscrowDeployable,
  buildSwapOnWithdraw,
} from '@oxide/oxide-client/withdraw_escrows/swap.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, createPublicClient, getContract, http } from 'viem';

import { deploy, expectContractCode, expectNoContractCode, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import {
  WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
  depositToAlice,
  startWithdrawalRelayer,
} from './test_utils/withdrawal_relayer.js';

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
 * answer and anvil gas prices — a break-even of about 70 DAI with the DAI-for-gas swap — so 100 DAI clears
 * `minPayout`.
 *
 * TODO(benesjan): This tip only exists because the deploy-and-swap is not atomic with withdrawal processing that funds
 * the escrow. To make it atomic (and drop this second tip), we need a withdraw-and-execute flow where processing
 * the withdrawal also runs the swap in the same tx.
 */
const SWAP_TIP = 100n * 10n ** 18n;
/** USDT and USDC have 6 decimals, as on mainnet. */
const STABLE_DECIMALS = 6;
/** 0.99 USDT per DAI, scaled from DAI's 18 decimals to USDT's 6. */
const USDT_RATE = 99n * 10n ** 4n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;
/** The DAI the escrow swaps to ETH for Bob's gas, on a pair priced at the stubbed 2000 USD/ETH. */
const DAI_FOR_GAS = 20n * 10n ** 18n;
const PAIR_DAI_RESERVE = 100_000n * 10n ** 18n;
const PAIR_WETH_RESERVE = 50n * 10n ** 18n;
const GAS_ETH_OUT = (DAI_FOR_GAS * 997n * PAIR_WETH_RESERVE) / (PAIR_DAI_RESERVE * 1000n + DAI_FOR_GAS * 997n);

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
      const { l1Client } = deployL1ContractsValues;
      const publicClient = createPublicClient({
        chain: l1Client.chain,
        transport: http(getL1RpcUrl(rollupSetup)),
        ccipRead: false,
      });

      // The portal's TestERC20 plays DAI: the withdrawn asset, the escrow's swap input, and the relayer payout.
      const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      const dai = EthAddress.fromString(portal.token.address);
      const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });

      // The swap side: the USDT route is one hop through a pre-funded MockCurve3Pool, and the DAI for gas is one swap
      // on a pre-funded MockUniswapV2Pair that pays out MockWETH9. The router only serves the ETH route, and USDC only
      // marks that route's hop, so a bare router and a plain token do.
      const usdt = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, [
        'Mock USDT',
        'mUSDT',
        STABLE_DECIMALS,
      ]);
      const usdc = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, [
        'Mock USDC',
        'mUSDC',
        STABLE_DECIMALS,
      ]);
      const weth = await deploy(l1Client, MockWETH9Abi, MockWETH9Bytecode);
      const pair = await deploy(l1Client, MockUniswapV2PairAbi, MockUniswapV2PairBytecode, [dai.toString(), weth]);
      await waitForL1(l1Client, await portal.token.write.mint([pair, PAIR_DAI_RESERVE]));
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: weth,
          abi: MockWETH9Abi,
          functionName: 'deposit',
          value: PAIR_WETH_RESERVE,
        }),
      );
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: weth,
          abi: MockWETH9Abi,
          functionName: 'transfer',
          args: [pair, PAIR_WETH_RESERVE],
        }),
      );
      await waitForL1(
        l1Client,
        await l1Client.writeContract({ address: pair, abi: MockUniswapV2PairAbi, functionName: 'sync' }),
      );
      const router = await deploy(l1Client, MockUniversalRouterAbi, MockUniversalRouterBytecode);
      const threePool = await deploy(l1Client, MockCurve3PoolAbi, MockCurve3PoolBytecode);
      const usdtContract = getContract({ address: usdt, abi: MintableTokenAbi, client: l1Client });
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
      const swapEscrowFactoryV2 = await deploySwapEscrowFactory(l1Client, publicClient, {
        dai: dai.toString(),
        usdc,
        usdt,
        weth,
        router,
        threePool,
        ethUsdFeed: rollupSetup.priceFeed.toString(),
        daiWethPair: pair,
      });
      // The client caps daiForGas with its own copy of the contract constant.
      const escrowImplementation = await publicClient.readContract({
        address: swapEscrowFactoryV2,
        abi: SwapEscrowFactoryAbi,
        functionName: 'IMPLEMENTATION',
      });
      expect(
        await publicClient.readContract({
          address: escrowImplementation,
          abi: SwapEscrowAbi,
          functionName: 'MAX_DAI_FOR_GAS',
        }),
      ).toBe(MAX_DAI_FOR_GAS);

      // The waiting mechanism under test depends on the production profit policy: the unfunded escrow quotes payout
      // 0, below the gas-priced `minPayout` (the ETH/USD feed stub is installed by RollupSetup), so the relayer
      // defers instead of submitting a no-op.
      const { store, relayer, executor, waitForOperation, stop } = await startWithdrawalRelayer(
        rollupSetup,
        portal,
        broadcaster,
      );
      try {
        logger.info('Alice deposits');
        const [alice] = accounts;
        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);

        logger.info('Alice submits the withdraw + broadcast as one L2 tx');
        const swapArgs: SwapOnWithdrawArgs = {
          broadcaster,
          swapEscrowFactoryV2: EthAddress.fromString(swapEscrowFactoryV2),
          dai,
          from: alice,
          plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress,
          amount: DEPOSIT_AMOUNT,
          withdrawalRelayerTip: WITHDRAWAL_RELAYER_TIP,
          proverTip: PROVER_TIP,
          fpcFundingCut: await portal.portal.getFpcFundingCut(),
          route: SwapRoute.USDT,
          l1Recipient: BOB_L1_RECIPIENT,
          daiForGas: DAI_FOR_GAS,
          minEthForGas: GAS_ETH_OUT,
          recoveryAccount: RECOVERY_ACCOUNT,
          relayerTip: SWAP_TIP,
        };
        const swap = buildSwapOnWithdraw(swapArgs);

        // The RPC-free prediction must match the factory's CREATE2 rule exactly.
        const escrowArgs = {
          route: SwapRoute.USDT,
          recipient: BOB_L1_RECIPIENT.toString(),
          daiForGas: DAI_FOR_GAS,
          minEthForGas: GAS_ETH_OUT,
          recoveryCommitment: deriveRecoveryCommitment(swap.recoverySalt, RECOVERY_ACCOUNT).toString(),
          relayerTip: SWAP_TIP,
          nonce: swap.nonce,
        };
        const escrow = swap.escrow.toString() as Address;
        expect(escrow.toLowerCase()).toBe(
          (await predictSwapEscrowAddress(publicClient, swapEscrowFactoryV2, escrowArgs)).toLowerCase(),
        );
        // The wallet's check before the L2 burn. A contract without this `Args` layout reverts it, as the old factory
        // would; the router stands in for one here.
        await assertSwapEscrowDeployable(publicClient, swap);
        const swapOnWrongFactory = buildSwapOnWithdraw({
          ...swapArgs,
          swapEscrowFactoryV2: EthAddress.fromString(router),
        });
        await expect(assertSwapEscrowDeployable(publicClient, swapOnWrongFactory)).rejects.toThrow(/did not confirm/);

        const deployCalldata = Buffer.from(encodeSwapEscrowDeploy(escrowArgs).slice(2), 'hex');
        // The escrow only holds anything once the withdrawal that funds it settles.
        const swapCondition: L1OperationCondition = L1OperationCondition.balance(dai, swap.escrow);
        const swapOperation = {
          target: EthAddress.fromString(swapEscrowFactoryV2),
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
        const discovered = await waitForOperation(operationId);
        const withdrawal = (await store.getPendingL1Operation(withdrawalId))!;
        expect(withdrawal.l2TxHash).toBe(receipt.txHash.toString());
        expect(discovered.l2TxHash).toBe(withdrawal.l2TxHash);
        expect(withdrawal.status).toBe('waiting');
        expect(discovered.target.equals(EthAddress.fromString(swapEscrowFactoryV2))).toBe(true);
        expect(discovered.payoutToken.equals(dai)).toBe(true);
        expect(discovered.calldata.equals(deployCalldata)).toBe(true);

        // The condition mechanism, end-to-end with the stock relayer. The escrow is empty until the withdrawal
        // settles, so the operation is held `waiting` and is never simulated: no quote, no retry budget spent,
        // no RPC cost per poll.
        expect(discovered.condition).toEqual(swapCondition);
        expect(discovered.status).toBe('waiting');
        await expect(store.listPendingL1Operations()).resolves.toHaveLength(0);
        await sleep(2 * WITHDRAWAL_RELAYER_POLL_INTERVAL_MS);
        const stillWaiting = (await store.getPendingL1Operation(operationId))!;
        expect(stillWaiting.status).toBe('waiting');
        expect(stillWaiting.lastCheckedAt).toBeUndefined();
        expect(stillWaiting.lastReason).toBeUndefined();
        expect(stillWaiting.attempts).toBe(0);
        // Nothing was deployed and nothing moved: a waiting operation is a database row and no more.
        await expectNoContractCode(l1Client, escrow);
        expect(await portal.getPublicTokenBalance(swap.escrow)).toBe(0n);

        await rollupSetup.waitForReceiptProven(receipt);
        await waitForOperation(withdrawalId, row => row.status === 'executed');

        // The escrow is funded: the condition fires and the operation joins the quote loop.
        await waitForOperation(operationId, row => row.status === 'executed');

        // The funded escrow paid Bob ETH for gas and USDT for the rest, and paid the relayer key its DAI tip through
        // the executor's sweep.
        expect(await publicClient.getBalance({ address: BOB_L1_RECIPIENT.toString() })).toBe(GAS_ETH_OUT);
        expect((await usdtContract.read.balanceOf([BOB_L1_RECIPIENT.toString()])) as bigint).toBe(
          ((ESCROW_FUNDING - SWAP_TIP - DAI_FOR_GAS) * USDT_RATE) / 10n ** 18n,
        );
        expect(await portal.getPublicTokenBalance(relayer)).toBe(WITHDRAWAL_RELAYER_TIP + SWAP_TIP);
        expect(await portal.getPublicTokenBalance(executor)).toBe(0n);
        expect(await portal.getPublicTokenBalance(swap.escrow)).toBe(0n);
        await expectContractCode(l1Client, escrow);
        logger.info(`Swap executed; relayer ${relayer} earned ${SWAP_TIP}`);
      } finally {
        await stop();
      }
    },
    TIMEOUT,
  );
});
