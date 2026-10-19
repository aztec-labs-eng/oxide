import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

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
  OxidePortalAbi,
  SwapExecutorAbi,
  SwapExecutorBytecode,
  SwapRoute,
  decodeSwapWithdrawalPayload,
  encodeSwapExecutorRecover,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { prepareSwapExecutorRecover } from '@oxide/oxide-client/atlatl/swap_executor_recover.js';
import { buildWithdrawalFinalizationArgs } from '@oxide/oxide-client/atlatl/withdrawal_finalization.js';
import type { WithdrawalExecutor } from '@oxide/oxide-client/executors/plain_withdrawal_executor.js';
import {
  buildSwapWithdrawal,
  deriveSwapRecoverySalt,
  swapRecoverySaltFields,
} from '@oxide/oxide-client/executors/swap_executor.js';
import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Abi, type Address, type PublicClient, createPublicClient, getContract, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { deploy, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import { depositToAlice, startWithdrawalRelayer } from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
// The relayer tip is the relayer's only payout: the withdrawal and the swap settle in one L1 transaction. It clears the
// gas-priced `minPayout` of that transaction at the stubbed 2000 USD/ETH feed answer.
const RELAYER_TIP = 200n * 10n ** 18n;
/** The fee that the swap executor pays to FEE_BENEFICIARY from each withdrawal. */
const SWAP_FEE = 5n * 10n ** 18n;
/** USDT and USDC have 6 decimals, as on mainnet. */
const STABLE_DECIMALS = 6;
/** 0.99 USDT per DAI, scaled from DAI's 18 decimals to USDT's 6. */
const USDT_RATE = 99n * 10n ** 4n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;
/** The DAI the executor swaps to ETH for Bob's gas, on a pair priced at the stubbed 2000 USD/ETH. */
const DAI_FOR_GAS = 20n * 10n ** 18n;
const PAIR_DAI_RESERVE = 100_000n * 10n ** 18n;
const PAIR_WETH_RESERVE = 50n * 10n ** 18n;
const GAS_ETH_OUT = (DAI_FOR_GAS * 997n * PAIR_WETH_RESERVE) / (PAIR_DAI_RESERVE * 1000n + DAI_FOR_GAS * 997n);

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const RECOVERY_TARGET = EthAddress.fromString(`0x${'7a76e7'.padStart(40, '0')}`);
const FEE_BENEFICIARY = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);

/** The errors that `OxidePortal.withdraw` can bubble up from the swap executor, so that viem decodes them. */
const PORTAL_WITH_EXECUTOR_ERRORS_ABI = [
  ...OxidePortalAbi,
  ...SwapExecutorAbi.filter(item => item.type === 'error'),
] as Abi;

describe('e2e_swap_on_withdraw', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  let dai: EthAddress;
  let usdt: Address;
  let swapExecutor: WithdrawalExecutor;
  let publicClient: PublicClient;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    const { l1Client } = deployL1ContractsValues;
    publicClient = createPublicClient({
      chain: l1Client.chain,
      transport: http(getL1RpcUrl(rollupSetup)),
      ccipRead: false,
    });

    // The portal's TestERC20 plays DAI: the withdrawn asset, the swap input, and the relayer payout.
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: 2n * DEPOSIT_AMOUNT });
    dai = EthAddress.fromString(portal.token.address);
    ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));

    // The swap side: the USDT route is one hop through a pre-funded MockCurve3Pool, and the DAI for gas is one swap
    // on a pre-funded MockUniswapV2Pair that pays out MockWETH9. The router only serves the ETH route, and USDC only
    // marks that route's hop, so a bare router and a plain token do.
    usdt = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, ['Mock USDT', 'mUSDT', STABLE_DECIMALS]);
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
    // One executor serves every swap withdrawal of the portal. The ETH/USD feed stub that RollupSetup installs prices
    // the executor's ETH-route min-out (unused on the USDT route).
    const swapExecutorAddress = EthAddress.fromString(
      await deploy(l1Client, SwapExecutorAbi, SwapExecutorBytecode, [
        portal.portal.address.toString(),
        SWAP_FEE,
        FEE_BENEFICIARY.toString(),
        usdc,
        usdt,
        weth,
        router,
        threePool,
        rollupSetup.priceFeed.toString(),
        pair,
      ]),
    );
    swapExecutor = { address: swapExecutorAddress, fee: SWAP_FEE };
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it('caps daiForGas in the client at the executor MAX_DAI_FOR_GAS', async () => {
    expect(
      await publicClient.readContract({
        address: swapExecutor.address.toString(),
        abi: SwapExecutorAbi,
        functionName: 'MAX_DAI_FOR_GAS',
      }),
    ).toBe(MAX_DAI_FOR_GAS);
  });

  it(
    'relays an unlisted swap executor and pays one relayer tip',
    async () => {
      const { relayer, executor, waitForOperation, stop } = await startWithdrawalRelayer(
        rollupSetup,
        portal,
        broadcaster,
      );
      try {
        const [alice] = rollupSetup.context.accounts;
        logger.info('Alice deposits');
        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);

        const feeBeneficiaryBalance = await portal.getPublicTokenBalance(FEE_BENEFICIARY);

        logger.info('Alice withdraws through the swap executor and broadcasts the finalization request');
        const swap = buildSwapWithdrawal({
          from: alice,
          executor: swapExecutor,
          route: SwapRoute.USDT,
          l1Recipient: BOB_L1_RECIPIENT,
          daiForGas: DAI_FOR_GAS,
          minEthForGas: GAS_ETH_OUT,
          relayerTip: RELAYER_TIP,
          amount: DEPOSIT_AMOUNT,
          proverTip: PROVER_TIP,
          recoveryAccount: EthAddress.random(),
          finalizationRequestBroadcastParams: { broadcaster, portal: portal.portal.address, payoutToken: dai },
        });
        const { receipt, withdrawals } = await portal.prebuiltOps(swap.operation).submit(alice);
        const withdrawalId = withdrawals[0].finalizationRequest!.operationId;

        await rollupSetup.waitForReceiptProven(receipt);
        await waitForOperation(withdrawalId, row => row.status === 'executed');

        // One L1 transaction paid the fee, Bob ETH for gas and USDT for the rest, and the relayer its only tip.
        const usdtContract = getContract({ address: usdt, abi: MintableTokenAbi, client: publicClient });
        expect(await publicClient.getBalance({ address: BOB_L1_RECIPIENT.toString() })).toBe(GAS_ETH_OUT);
        expect((await usdtContract.read.balanceOf([BOB_L1_RECIPIENT.toString()])) as bigint).toBe(
          ((DEPOSIT_AMOUNT - PROVER_TIP - SWAP_FEE - RELAYER_TIP - DAI_FOR_GAS) * USDT_RATE) / 10n ** 18n,
        );
        expect(await portal.getPublicTokenBalance(FEE_BENEFICIARY)).toBe(feeBeneficiaryBalance + SWAP_FEE);
        expect(await portal.getPublicTokenBalance(relayer)).toBe(RELAYER_TIP);
        expect(await portal.getPublicTokenBalance(executor)).toBe(0n);
        expect(await portal.getPublicTokenBalance(swapExecutor.address)).toBe(0n);
      } finally {
        await stop();
      }
    },
    TIMEOUT,
  );

  it(
    'pays the DAI to the recovery target when the swap cannot run, from the owner recovery chunk alone',
    async () => {
      const { aztecNode, accounts, deployL1ContractsValues } = rollupSetup.context;
      const { l1Client } = deployL1ContractsValues;
      const [alice] = accounts;
      const recoveryAccount = privateKeyToAccount(getL1PrivateKey(8));
      const walletSecret = Fr.random();

      logger.info('Alice deposits');
      await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);

      // The pair can never pay its whole WETH reserve, so the gas swap of this withdrawal always reverts.
      const fields = {
        route: SwapRoute.USDT,
        recipient: BOB_L1_RECIPIENT,
        daiForGas: DAI_FOR_GAS,
        minEthForGas: PAIR_WETH_RESERVE,
        relayerTip: 0n,
        amount: DEPOSIT_AMOUNT,
        proverTip: PROVER_TIP,
      };
      const recoverySalt = deriveSwapRecoverySalt(walletSecret, fields);
      const swap = buildSwapWithdrawal({
        from: alice,
        executor: swapExecutor,
        route: fields.route,
        l1Recipient: fields.recipient,
        daiForGas: fields.daiForGas,
        minEthForGas: fields.minEthForGas,
        relayerTip: fields.relayerTip,
        amount: fields.amount,
        proverTip: fields.proverTip,
        recoveryAccount: EthAddress.fromString(recoveryAccount.address),
        recoverySalt,
      });

      logger.info('Alice withdraws through the swap executor and broadcasts no finalization request');
      const { receipt } = await portal.prebuiltOps(swap.operation).submit(alice);
      await rollupSetup.waitForReceiptProven(receipt);

      logger.info('A fresh PXE recovers the withdrawal and derives the recovery salt again');
      const [withdrawal] = await portal.recoverWithdrawals(alice, receipt.txHash);
      expect(withdrawal.finalizationData.executor.equals(swapExecutor.address)).toBe(true);
      expect(decodeSwapWithdrawalPayload(withdrawal.finalizationData.userPayload)).toEqual(
        decodeSwapWithdrawalPayload(swap.operation.userPayload),
      );
      const recoveredSalt = deriveSwapRecoverySalt(walletSecret, swapRecoverySaltFields(withdrawal.finalizationData));
      expect(recoveredSalt).toEqual(recoverySalt);

      const archiveRoot = await rollupSetup.getArchiveRootForReceipt(await aztecNode.getTxReceipt(withdrawal.txHash));
      const selfRelay = await buildWithdrawalFinalizationArgs(portal.l1Context(), {
        withdrawal,
        archiveRoot,
        relayerPayload: encodeExecutorRelayerPayload({ tipRecipient: EthAddress.fromString(l1Client.account.address) }),
      });
      await expect(
        publicClient.simulateContract({
          account: l1Client.account.address,
          address: portal.portal.address.toString(),
          abi: PORTAL_WITH_EXECUTOR_ERRORS_ABI,
          functionName: 'withdraw',
          args: [selfRelay],
        }),
      ).rejects.toThrow(/SwapExecutor__EthForGasBelowMin/);

      logger.info('The recovery account signs the recover call, and another account submits it');
      const deadline = (await publicClient.getBlock()).timestamp + 3600n;
      const { withdrawArgs, digest } = await prepareSwapExecutorRecover(portal.l1Context(), {
        withdrawal,
        archiveRoot,
        target: RECOVERY_TARGET,
        deadline,
      });
      const signature = await recoveryAccount.signMessage({ message: { raw: digest } });
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({
          to: swapExecutor.address.toString(),
          data: encodeSwapExecutorRecover({
            withdrawArgs,
            recoverySalt: recoveredSalt.toString(),
            account: recoveryAccount.address,
            signature,
            target: RECOVERY_TARGET.toString(),
            deadline,
          }),
        }),
      );

      expect(await portal.getPublicTokenBalance(RECOVERY_TARGET)).toBe(DEPOSIT_AMOUNT - PROVER_TIP - SWAP_FEE);
      expect(await portal.getPublicTokenBalance(swapExecutor.address)).toBe(0n);
      expect(
        await publicClient.readContract({
          address: portal.portal.address.toString(),
          abi: OxidePortalAbi,
          functionName: '$isWithdrawalSpent',
          args: [withdrawArgs.withdrawalId],
        }),
      ).toBe(true);
    },
    TIMEOUT,
  );
});
