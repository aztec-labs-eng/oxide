import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxReceipt } from '@aztec-labs/stdlib/tx';

import {
  MintableTokenAbi,
  MintableTokenBytecode,
  MockCurve3PoolAbi,
  MockCurve3PoolBytecode,
} from '@oxide/l1-contracts';
import {
  CurveAdapterAbi,
  CurveAdapterBytecode,
  MultiStepExecutorAbi,
  MultiStepExecutorBytecode,
} from '@oxide/l1-contracts/artifacts.js';
import { adapters, withdrawalRoute } from '@oxide/l1-contracts/multi_step/index.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { buildMultiStepWithdrawal } from '@oxide/oxide-client/executors/multi_step_withdrawal.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, getContract } from 'viem';

import { deploy, waitForL1 } from './test_utils/l1/l1.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import { type WithdrawalRelayer, depositToAlice, startWithdrawalRelayer } from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const AMOUNT = 1_000n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
// The relayer's payout. It clears the gas-priced `minPayout` at the stubbed 2000 USD/ETH feed.
const RELAYER_TIP = 100n * 10n ** 18n;
const FEE_POOL_CUT = 5n * 10n ** 18n;
const CAROL_DAI = 20n * 10n ** 18n;
const REMAINDER = AMOUNT - PROVER_TIP - RELAYER_TIP - FEE_POOL_CUT - CAROL_DAI;
/** 0.99 USDT per DAI, scaled from DAI's 18 decimals to USDT's 6. */
const USDT_RATE = 99n * 10n ** 4n;
const USDT_OUT = (REMAINDER * USDT_RATE) / 10n ** 18n;
const POOL_LIQUIDITY = 1_000_000n * 10n ** 6n;

const BOB = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL = EthAddress.fromString(`0x${'ca201'.padStart(40, '0')}`);
const FEE_POOL = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);
const RECOVERY_ACCOUNT = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);

describe('e2e_multi_step_withdrawal', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let l1Client: ExtendedViemWalletClient;
  let dai: Address;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice] = rollupSetup.context.accounts;
    ({ l1Client } = rollupSetup.context.deployL1ContractsValues);
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: AMOUNT });
    dai = portal.token.address;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'finalizes a multi-step withdrawal through the relayer, swapping the remainder on Curve',
    async () => {
      const l1 = await deployExecutorAndCurvePool();
      const { contract: broadcaster } = await BroadcasterContract.deploy(rollupSetup.context.wallet).send({
        from: alice,
      });
      const relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      try {
        await depositToAlice(rollupSetup, portal, AMOUNT);

        // Alice wants a fixed amount of DAI for Carol, and the rest swapped to USDT on Curve for Bob.
        const compiledRoute = withdrawalRoute({ token: dai })
          .fixed(CAROL_DAI, lane => lane.to(CAROL.toString()))
          .remainder(lane =>
            lane
              .step(l1.steps.curve.exchange({ pool: l1.pool, from: dai, to: l1.usdt.address, minOut: USDT_OUT }))
              .to(BOB.toString()),
          );
        const { operation } = buildMultiStepWithdrawal({
          from: alice,
          executor: EthAddress.fromString(l1.executor),
          amount: AMOUNT,
          proverTip: PROVER_TIP,
          relayerTip: RELAYER_TIP,
          feePoolCut: { amount: FEE_POOL_CUT, beneficiary: FEE_POOL },
          compiledRoute,
          recoveryAccount: RECOVERY_ACCOUNT,
          finalizationRequestBroadcastParams: {
            broadcaster,
            portal: portal.portal.address,
            payoutToken: EthAddress.fromString(dai),
          },
        });
        // One L2 tx initiates the withdrawal and broadcasts its finalization request.
        const { receipt, withdrawals } = await portal.prebuiltOps(operation).submit(alice);
        const { operationId } = withdrawals[0].finalizationRequest!;

        await waitForRelayerToFinalize(relayer, operationId, receipt);
        await assertEveryoneWasPaid(l1, relayer);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );

  /** The executor, the Curve adapter, and a funded 3pool that sells USDT at `USDT_RATE`. */
  async function deployExecutorAndCurvePool() {
    const executor = await deploy(l1Client, MultiStepExecutorAbi, MultiStepExecutorBytecode);
    const curveAdapter = await deploy(l1Client, CurveAdapterAbi, CurveAdapterBytecode);
    const usdc = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, ['Mock USDC', 'mUSDC', 6]);
    const usdtAddress = await deploy(l1Client, MintableTokenAbi, MintableTokenBytecode, ['Mock USDT', 'mUSDT', 6]);
    const coins = [dai, usdc, usdtAddress] as const;
    const threePool = await deployMockCurve3Pool(l1Client, {
      coins,
      out: usdtAddress,
      rate: USDT_RATE,
      liquidity: POOL_LIQUIDITY,
    });
    return {
      executor,
      curveAdapter,
      steps: adapters({ chainId: BigInt(l1Client.chain.id), configs: { curve: { address: curveAdapter } } }),
      pool: { address: threePool, coins },
      usdt: getContract({ address: usdtAddress, abi: MintableTokenAbi, client: l1Client }),
    };
  }
  type L1Side = Awaited<ReturnType<typeof deployExecutorAndCurvePool>>;

  /** The relayer holds the request until the Outbox carries the message, then finalizes it. */
  async function waitForRelayerToFinalize(relayer: WithdrawalRelayer, operationId: Hex, receipt: TxReceipt) {
    const discovered = await relayer.waitForOperation(operationId);
    expect(discovered.target.equals(portal.portal.address)).toBe(true);
    expect(discovered.condition).toEqual(L1OperationCondition.messageInOutbox());
    expect(discovered.status).toBe('waiting');
    logger.info('Waiting for the initiation to prove');
    await rollupSetup.waitForReceiptProven(receipt);
    await relayer.waitForOperation(operationId, row => row.status === 'executed');
  }

  /** The tip, the fee pool cut, Carol's DAI and Bob's USDT were paid, and nothing stayed behind. */
  async function assertEveryoneWasPaid({ executor, curveAdapter, usdt }: L1Side, relayer: WithdrawalRelayer) {
    expect(await portal.getPublicTokenBalance(relayer.relayer)).toBe(RELAYER_TIP);
    expect(await portal.getPublicTokenBalance(FEE_POOL)).toBe(FEE_POOL_CUT);
    expect(await portal.getPublicTokenBalance(CAROL)).toBe(CAROL_DAI);
    expect(await usdt.read.balanceOf([BOB.toString()])).toBe(USDT_OUT);
    expect(await portal.getPublicTokenBalance(BOB)).toBe(0n);
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
    expect(await portal.getPublicTokenBalance(EthAddress.fromString(curveAdapter))).toBe(0n);
    expect(await portal.getPublicTokenBalance(relayer.executor)).toBe(0n);
    expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
  }
});

/** Deploys a 3pool of `coins` that sells `out`, a mintable token, at `rate` per 1e18 of input, funded with `liquidity`. */
async function deployMockCurve3Pool(
  l1Client: ExtendedViemWalletClient,
  p: { coins: readonly [Address, Address, Address]; out: Address; rate: bigint; liquidity: bigint },
): Promise<Address> {
  const pool = await deploy(l1Client, MockCurve3PoolAbi, MockCurve3PoolBytecode);
  const out = getContract({ address: p.out, abi: MintableTokenAbi, client: l1Client });
  const poolContract = getContract({ address: pool, abi: MockCurve3PoolAbi, client: l1Client });
  const mintTx = await out.write.mint([pool, p.liquidity]);
  await waitForL1(l1Client, mintTx);
  const setCoinsTx = await poolContract.write.setCoins([...p.coins]);
  await waitForL1(l1Client, setCoinsTx);
  const setRateTx = await poolContract.write.setRate([p.out, p.rate]);
  await waitForL1(l1Client, setRateTx);
  return pool;
}
