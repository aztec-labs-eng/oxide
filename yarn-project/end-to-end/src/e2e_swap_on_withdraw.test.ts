import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  CurveAdapterAbi,
  CurveAdapterBytecode,
  MakerPsmAdapterAbi,
  MakerPsmAdapterBytecode,
  MintableTokenAbi,
  MintableTokenBytecode,
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
  MockUniversalRouterAbi,
  MockUniversalRouterBytecode,
  MockWETH9Abi,
  MockWETH9Bytecode,
  MultiStepExecutorAbi,
  MultiStepExecutorBytecode,
  OxidePortalAbi,
  SwapRoute,
  UniswapV3AdapterAbi,
  UniswapV3AdapterBytecode,
  WethAdapterAbi,
  WethAdapterBytecode,
  decodeMultiStepPayload,
  encodeMultiStepRecover,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { prepareMultiStepRecover } from '@oxide/oxide-client/atlatl/multi_step_recover.js';
import { buildWithdrawalFinalizationArgs } from '@oxide/oxide-client/atlatl/withdrawal_finalization.js';
import {
  deriveMultiStepRecoverySalt,
  multiStepRecoverySaltFields,
} from '@oxide/oxide-client/executors/multi_step_executor.js';
import type { WithdrawalExecutor } from '@oxide/oxide-client/executors/plain_withdrawal_executor.js';
import {
  type SwapAdapters,
  type SwapMarkets,
  type SwapWithdrawalArgs,
  buildSwapWithdrawal,
  swapRouteAmountIn,
} from '@oxide/oxide-client/executors/swap_withdrawal.js';
import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type PublicClient, createPublicClient, getContract, http } from 'viem';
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
/** The fee that the multi-step executor pays to FEE_BENEFICIARY from each withdrawal. */
const SWAP_FEE = 5n * 10n ** 18n;
/** USDT and USDC have 6 decimals, as on mainnet. */
const STABLE_DECIMALS = 6;
/** 0.99 USDT per DAI, scaled from DAI's 18 decimals to USDT's 6. */
const USDT_RATE = 99n * 10n ** 4n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;
/** The DAI that the withdrawal swaps to ETH for Bob's gas, at the router's 2000 DAI/WETH. */
const DAI_FOR_GAS = 20n * 10n ** 18n;
const WETH_PER_DAI_WAD = 10n ** 18n / 2000n;
const ROUTER_WETH_LIQUIDITY = 10n ** 18n;
const GAS_ETH_OUT = (DAI_FOR_GAS * WETH_PER_DAI_WAD) / 10n ** 18n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const RECOVERY_RECIPIENT = EthAddress.fromString(`0x${'7a76e7'.padStart(40, '0')}`);
const FEE_BENEFICIARY = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);

describe('e2e_swap_on_withdraw', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  let usdt: Address;
  let executor: WithdrawalExecutor;
  let markets: SwapMarkets;
  let adapters: SwapAdapters;
  let publicClient: PublicClient;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** The USDT route with a gas swap: one transfer and call each for the gas, and one each for the route. */
  function usdtSwapArgs(overrides: Partial<SwapWithdrawalArgs>): SwapWithdrawalArgs {
    const args: SwapWithdrawalArgs = {
      from: rollupSetup.context.accounts[0],
      executor,
      markets,
      adapters,
      route: SwapRoute.USDT,
      l1Recipient: BOB_L1_RECIPIENT,
      minOut: 0n,
      daiForGas: DAI_FOR_GAS,
      minEthForGas: GAS_ETH_OUT,
      relayerTip: RELAYER_TIP,
      amount: DEPOSIT_AMOUNT,
      proverTip: PROVER_TIP,
      recoveryAccount: EthAddress.random(),
      ...overrides,
    };
    return { ...args, minOut: (swapRouteAmountIn(args) * USDT_RATE) / 10n ** 18n };
  }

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
    const dai = EthAddress.fromString(portal.token.address);
    ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));

    // The swap side: the USDT route is one hop through a pre-funded MockCurve3Pool, and the DAI for gas is one hop
    // through a MockUniversalRouter that pays out the MockWETH9 it holds. USDC only marks the 3pool's coin.
    usdt = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, ['Mock USDT', 'mUSDT', STABLE_DECIMALS]);
    const usdc = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, [
      'Mock USDC',
      'mUSDC',
      STABLE_DECIMALS,
    ]);
    const weth = await deploy(l1Client, MockWETH9Abi, MockWETH9Bytecode);
    const router = await deploy(l1Client, MockUniversalRouterAbi, MockUniversalRouterBytecode);
    await waitForL1(
      l1Client,
      await l1Client.writeContract({
        address: weth,
        abi: MockWETH9Abi,
        functionName: 'deposit',
        value: ROUTER_WETH_LIQUIDITY,
      }),
    );
    await waitForL1(
      l1Client,
      await l1Client.writeContract({
        address: weth,
        abi: MockWETH9Abi,
        functionName: 'transfer',
        args: [router, ROUTER_WETH_LIQUIDITY],
      }),
    );
    await waitForL1(
      l1Client,
      await l1Client.writeContract({
        address: router,
        abi: MockUniversalRouterAbi,
        functionName: 'setRate',
        args: [weth, WETH_PER_DAI_WAD],
      }),
    );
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
    markets = {
      dai,
      usdc: EthAddress.fromString(usdc),
      weth: EthAddress.fromString(weth),
      threePool: EthAddress.fromString(threePool),
      // Only the USDC and ETH routes swap on the PSM, and this suite runs neither.
      makerPsm: EthAddress.ZERO,
    };

    // One executor and one set of adapters serve every swap withdrawal of the portal.
    const executorAddress = await deploy(l1Client, MultiStepExecutorAbi, MultiStepExecutorBytecode, [
      portal.portal.address.toString(),
      SWAP_FEE,
      FEE_BENEFICIARY.toString(),
    ]);
    executor = { address: EthAddress.fromString(executorAddress), fee: SWAP_FEE };
    adapters = {
      curve: EthAddress.fromString(await deploy(l1Client, CurveAdapterAbi, CurveAdapterBytecode)),
      makerPsm: EthAddress.fromString(await deploy(l1Client, MakerPsmAdapterAbi, MakerPsmAdapterBytecode)),
      uniswapV3: EthAddress.fromString(await deploy(l1Client, UniswapV3AdapterAbi, UniswapV3AdapterBytecode, [router])),
      weth: EthAddress.fromString(await deploy(l1Client, WethAdapterAbi, WethAdapterBytecode, [weth])),
    };
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'relays a swap withdrawal in one L1 tx and pays the relayer its tip',
    async () => {
      const {
        relayer,
        executor: operationExecutor,
        waitForOperation,
        stop,
      } = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      try {
        const [alice] = rollupSetup.context.accounts;
        logger.info('Alice deposits');
        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);

        const feeBeneficiaryBalance = await portal.getPublicTokenBalance(FEE_BENEFICIARY);

        logger.info('Alice withdraws through the multi-step executor and broadcasts the finalization request');
        const swap = buildSwapWithdrawal(
          usdtSwapArgs({
            finalizationRequestBroadcastParams: {
              broadcaster,
              portal: portal.portal.address,
              payoutToken: markets.dai,
            },
          }),
        );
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
        expect(await portal.getPublicTokenBalance(operationExecutor)).toBe(0n);
        for (const holder of [executor.address, adapters.curve, adapters.uniswapV3, adapters.weth]) {
          expect(await portal.getPublicTokenBalance(holder)).toBe(0n);
        }
      } finally {
        await stop();
      }
    },
    TIMEOUT,
  );

  it(
    'pays the DAI to the recovery recipient when the swap cannot run',
    async () => {
      const { aztecNode, accounts, deployL1ContractsValues } = rollupSetup.context;
      const { l1Client } = deployL1ContractsValues;
      const [alice] = accounts;
      const recoveryAccount = privateKeyToAccount(getL1PrivateKey(8));
      const walletSecret = Fr.random();

      logger.info('Alice deposits');
      await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);

      // The router pays less ETH than the gas swap asks for, so the finalization of this withdrawal always reverts.
      const swap = buildSwapWithdrawal(
        usdtSwapArgs({
          minEthForGas: GAS_ETH_OUT + 1n,
          relayerTip: 0n,
          recoveryAccount: EthAddress.fromString(recoveryAccount.address),
          walletSecret,
        }),
      );

      logger.info('Alice withdraws through the multi-step executor and broadcasts no finalization request');
      const { receipt } = await portal.prebuiltOps(swap.operation).submit(alice);
      await rollupSetup.waitForReceiptProven(receipt);

      logger.info('A fresh PXE recovers the withdrawal and derives the recovery salt again');
      const [withdrawal] = await portal.recoverWithdrawals(alice, receipt.txHash);
      expect(withdrawal.finalizationData.executor.equals(executor.address)).toBe(true);
      expect(decodeMultiStepPayload(withdrawal.finalizationData.userPayload)).toEqual(
        decodeMultiStepPayload(swap.operation.userPayload),
      );
      const recoveredSalt = deriveMultiStepRecoverySalt(
        walletSecret,
        multiStepRecoverySaltFields(withdrawal.finalizationData),
      );
      expect(recoveredSalt).toEqual(swap.recoverySalt);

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
          abi: OxidePortalAbi,
          functionName: 'withdraw',
          args: [selfRelay],
        }),
      ).rejects.toThrow(/MockUniversalRouter: too little received/);

      logger.info('The recovery account signs the recover call, and another account submits it');
      const deadline = (await publicClient.getBlock()).timestamp + 3600n;
      const { withdrawArgs, digest } = await prepareMultiStepRecover(portal.l1Context(), {
        withdrawal,
        archiveRoot,
        recipient: RECOVERY_RECIPIENT,
        deadline,
      });
      const signature = await recoveryAccount.signMessage({ message: { raw: digest } });
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({
          to: executor.address.toString(),
          data: encodeMultiStepRecover({
            withdrawArgs,
            recoverySalt: recoveredSalt.toString(),
            account: recoveryAccount.address,
            signature,
            recipient: RECOVERY_RECIPIENT.toString(),
            deadline,
          }),
        }),
      );

      expect(await portal.getPublicTokenBalance(RECOVERY_RECIPIENT)).toBe(DEPOSIT_AMOUNT - PROVER_TIP - SWAP_FEE);
      expect(await portal.getPublicTokenBalance(executor.address)).toBe(0n);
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
