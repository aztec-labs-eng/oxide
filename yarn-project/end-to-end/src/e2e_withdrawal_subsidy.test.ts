import { OutboxAbi } from '@aztec-foundation/l1-artifacts/OutboxAbi';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { StablecoinWithdrawalSubsidyAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { WEI_PER_ETH, gasCostInToken } from '@oxide/oxide-client/l1_operation_quote.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, getContract, parseEventLogs } from 'viem';

import {
  CORNER_RUNG,
  GAS_ROWS,
  type LadderFlow,
  closeGate,
  executeAfterRefill,
  executeAtRung,
  expectExecutedOnTheSubsidy,
  readRootJson,
  rungEthUsd,
} from './test_utils/gas_ladder.js';
import { PINNED_BASE_FEE_TX_FEES, setNextL1BaseFee } from './test_utils/l1/gas.js';
import { waitForL1 } from './test_utils/l1/l1.js';
import type { RelayerTransaction } from './test_utils/l1/relayer_transaction.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import {
  type WithdrawalRelayer,
  depositToAlice,
  expectStablecoinWithdrawalSubsidyMetersGas,
  startWithdrawalRelayer,
  withdrawWithBroadcast,
} from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const GWEI = 10n ** 9n;
const TOKEN = 10n ** 18n;
const DEPOSIT_AMOUNT = 1_000n * TOKEN;
const PROVER_TIP = 70n * TOKEN;
/**
 * The fee that the plain withdrawal executor takes from each withdrawal and pays to {@link FEE_BENEFICIARY}, as a
 * production deployment does. So a withdrawal makes the same token transfers as on mainnet.
 */
const WITHDRAWAL_FEE = TOKEN / 10n;
/** Receives the withdrawal fee. It already holds the token, as a production fee beneficiary does. */
const FEE_BENEFICIARY = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);

/** The pricing of the stablecoin withdrawal subsidy of v6-prod, from the seed of its DAI bridge. */
const PRODUCTION_PRICING: Record<
  'stablecoinWithdrawalSubsidyStartPriceWei' | 'maxSubsidyPerStablecoinWithdrawal',
  string
> = readRootJson('environments/deployments/seeds/v6-prod/bridges/brg-dai-v6.json').policies.pricing;
const START_PRICE_WEI = BigInt(PRODUCTION_PRICING.stablecoinWithdrawalSubsidyStartPriceWei);
const MAX_SUBSIDY = BigInt(PRODUCTION_PRICING.maxSubsidyPerStablecoinWithdrawal);
/** The relayer tip that a wallet puts in each plain withdrawal: `WITHDRAWAL_TIP` of the subsidy check's `flows.py`. */
const WALLET_TIP = TOKEN / 10n;
/** The subsidy pot. The suite draws far less, so the pot never binds. */
const SUBSIDY_POT = 10_000n * TOKEN;
/** The gas row of the suite's withdrawal: it pays the bridge token, with no gas share, from an empty executor. */
const GAS_ROW = GAS_ROWS.daiWithdrawalDai;

/**
 * The stablecoin withdrawal subsidy on chain: with the v6-prod pricing, the wallet's tip and a funded pot, a relayer at
 * the production floor finalizes a withdrawal at the target corner. The withdrawal pays its fixed tip, and the subsidy
 * pays the gas that it prices above its start price.
 *
 * The subsidy check tests each mainnet withdrawal flow at its target corner, at the gas bounds that a fork test pins,
 * and its quote property tests sample lower gas and ETH prices. It also settles each flow on a mainnet fork through the
 * relayer's cover rule. The corner case here checks the premises of a gas row on a real chain (see
 * `expectWithinGasRow`).
 * `e2e_relayer_floor` tests the relayer's floor decisions on withdrawals with no subsidy. Two decisions rest on the
 * subsidy, and this suite tests them: the corner case finalizes only because the relayer's quote counts the subsidy,
 * and the funding recovery case defers a withdrawal on an empty pot and finalizes it once the pot is funded.
 */
describe('e2e_withdrawal_subsidy', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  let relayer: WithdrawalRelayer;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    const { accounts, wallet, deployL1ContractsValues } = rollupSetup.context;
    portal = await new PortalFactory(rollupSetup).deployPortal({
      subsidyPricing: { withdrawalSubsidyStartPriceWei: START_PRICE_WEI, maxSubsidyPerWithdrawal: MAX_SUBSIDY },
      subsidyBudget: SUBSIDY_POT,
      // One deposit for each case.
      mintAmount: 2n * DEPOSIT_AMOUNT,
      plainWithdrawalExecutorFee: { fee: WITHDRAWAL_FEE, beneficiary: FEE_BENEFICIARY },
    });
    ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
    // Each withdrawal starts a new epoch, which prunes the unproven chain, so the setup is proven first.
    await rollupSetup.advanceAndProveEpoch();
    await closeGate(rollupSetup);
    relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
    // A relayer and a fee beneficiary that already hold the token. Without them, the first relayer transaction also
    // writes their new balances, so the result would depend on the order of the cases.
    for (const holder of [relayer.relayer, FEE_BENEFICIARY]) {
      await waitForL1(
        deployL1ContractsValues.l1Client,
        await portal.token.write.mint([holder.toString() as Address, 1n]),
      );
    }

    const subsidy = getContract({
      address: portal.stablecoinWithdrawalExecutor.subsidy.toString() as Address,
      abi: StablecoinWithdrawalSubsidyAbi,
      client: deployL1ContractsValues.l1Client,
    });
    expect(await subsidy.read.$pricing()).toEqual([START_PRICE_WEI, MAX_SUBSIDY]);
    expect(await portal.getPublicTokenBalance(portal.stablecoinWithdrawalExecutor.subsidy)).toBe(SUBSIDY_POT);

    // The Aztec L1 deploy pays tips of about 50 gwei. The relayer bids the lowest tip in the latest block, and the
    // sequencer bids the largest tip of the last blocks. Blocks with no tips bring both back to 1 gwei, as on a quiet
    // mainnet.
    await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  // The gate defers every operation between cases. A failed case's withdrawal stays pending, and the later case can
  // finalize it too, so each case finds its relayer transaction by its own recipient.
  afterEach(() => closeGate(rollupSetup));

  /**
   * Expects the relayer transaction `hash` to consume the only Outbox message of its epoch. Logs the shape of the
   * message's witness, the checkpoints of its epoch and the length of its path, and the gas of the transaction.
   */
  const expectOnlyMessageOfItsEpoch = async (hash: Hex) => {
    const { l1Client, l1ContractAddresses } = rollupSetup.context.deployL1ContractsValues;
    const outbox = l1ContractAddresses.outboxAddress.toString() as Address;
    const receipt = await l1Client.getTransactionReceipt({ hash });
    const consumed = parseEventLogs({ abi: OutboxAbi, eventName: 'MessageConsumed', logs: receipt.logs });
    expect(consumed).toHaveLength(1);
    const { epoch, leafId, numCheckpointsInEpoch } = consumed[0].args;
    const consumedInEpoch = await l1Client.getContractEvents({
      address: outbox,
      abi: OutboxAbi,
      eventName: 'MessageConsumed',
      args: { epoch },
      fromBlock: 0n,
    });
    expect(consumedInEpoch).toHaveLength(1);
    logger.info(
      `Relayer transaction ${hash} consumed the only message of epoch ${epoch}: ${numCheckpointsInEpoch} ` +
        `checkpoints, path length ${leafId.toString(2).length - 1}, gas used ${receipt.gasUsed}`,
    );
  };

  /**
   * A withdrawal from `portal` with the wallet's tip. Each one pays a new recipient, which finds its relayer
   * transaction, and is the only message that its Outbox epoch consumes.
   */
  const withdrawalFlow = (name: string): LadderFlow => {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    return {
      name,
      token: portal.token.address,
      share: WALLET_TIP,
      subsidy: portal.stablecoinWithdrawalExecutor.subsidy,
      potBalance: () => portal.getPublicTokenBalance(portal.stablecoinWithdrawalExecutor.subsidy),
      prepare: async () => {
        // The Outbox keeps one bitmap of consumed messages for each epoch. A withdrawal that is not the first of its
        // epoch writes a used word of that bitmap, which costs about 17k gas less. The previous withdrawal is proven,
        // so a new epoch can start.
        await rollupSetup.context.cheatCodes.rollup.advanceToNextEpoch();
        const recipient = EthAddress.random();
        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
        const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
          l1Recipient: recipient,
          amount: DEPOSIT_AMOUNT,
          processorTip: WALLET_TIP,
          proverTip: PROVER_TIP,
          executor: 'stablecoin',
        });
        await relayer.waitForOperation(operationId, row => row.status === 'waiting');
        // The gate defers the withdrawal once it is proven.
        await rollupSetup.waitForReceiptProven(receipt);
        return {
          operationId,
          relayerTransactionHash: async () => {
            const [paid] = await l1Client.getContractEvents({
              address: portal.token.address,
              abi: TestERC20Abi,
              eventName: 'Transfer',
              args: { to: recipient.toString() as Address },
              fromBlock: 0n,
            });
            expect(paid.args.value).toBe(DEPOSIT_AMOUNT - WALLET_TIP - PROVER_TIP - WITHDRAWAL_FEE);
            await expectOnlyMessageOfItsEpoch(paid.transactionHash);
            return paid.transactionHash;
          },
        };
      },
      expectSubsidyBound: (relayerTx, ethUsdAnswer) =>
        expectStablecoinWithdrawalSubsidyMetersGas(l1Client, portal, relayerTx, ethUsdAnswer),
    };
  };

  /**
   * Expects `relayerTx`, the withdrawal of the corner case, to hold the premises of the subsidy check's gas rows on
   * this chain:
   *
   * - The transaction ran at the corner: the base fee of its block is the corner's, and it paid at most
   *   `MAX_PRIORITY_FEE_WEI` on top. Each block's base fee is pinned once the block before it is mined, so the check
   *   reads the receipt.
   * - The `gasToCover` that the relayer sent is at most the `coverGas` of the gas row.
   * - The payout is at least what the executor requires plus 1 token-wei, the margin of the corner check.
   * - The gas that the subsidy did not price is at most the `unpricedGas` of the gas row. At a whole-dollar ETH price
   *   the subsidy is the priced gas times the gas price above the start price times that price, with no rounding, so
   *   the subsidy gives the priced gas back exactly.
   */
  const expectWithinGasRow = (relayerTx: RelayerTransaction) => {
    const { baseFeePerGas, gasToCover, tokenWeiPerEth, payout, subsidyPaid } = relayerTx;
    const txGasPrice = relayerTx.receipt.effectiveGasPrice;

    expect(baseFeePerGas).toBe(CORNER_RUNG.baseFeeWei);
    expect(txGasPrice).toBeGreaterThanOrEqual(baseFeePerGas);
    expect(txGasPrice).toBeLessThanOrEqual(baseFeePerGas + MAX_PRIORITY_FEE_WEI);
    expect(tokenWeiPerEth).toBe(rungEthUsd(CORNER_RUNG) * WEI_PER_ETH);

    expect(gasToCover).toBeLessThanOrEqual(BigInt(GAS_ROW.coverGas));
    expect(payout).toBeGreaterThanOrEqual(gasCostInToken(gasToCover, txGasPrice, tokenWeiPerEth) + 1n);

    // The cap and the pot do not bind, so the subsidy is the cost of the priced gas above the start price.
    expect(subsidyPaid).toBeGreaterThan(0n);
    expect(subsidyPaid).toBeLessThan(MAX_SUBSIDY);
    const tokenWeiPerGas = (txGasPrice - START_PRICE_WEI) * tokenWeiPerEth;
    expect((subsidyPaid * WEI_PER_ETH) % tokenWeiPerGas).toBe(0n);
    const pricedGas = (subsidyPaid * WEI_PER_ETH) / tokenWeiPerGas;
    logger.info(
      `withdrawal at ${CORNER_RUNG.name}: gasToCover ${gasToCover} (coverGas ${GAS_ROW.coverGas}), priced gas ` +
        `${pricedGas}, unpriced gas ${gasToCover - pricedGas} (unpricedGas ${GAS_ROW.unpricedGas})`,
    );
    expect(gasToCover - pricedGas).toBeLessThanOrEqual(BigInt(GAS_ROW.unpricedGas));
  };

  // The wallet's tip is far below the relayer's floor at the corner, so the relayer finalizes the withdrawal only if the
  // payout that it quotes counts the subsidy.
  it(
    `withdrawal at ${CORNER_RUNG.name}: a profitable relayer finalizes the withdrawal on the subsidy, within its gas row`,
    async () => {
      const relayerTx = await executeAtRung(rollupSetup, relayer, withdrawalFlow('withdrawal'), CORNER_RUNG);
      expectExecutedOnTheSubsidy(relayerTx, WALLET_TIP);
      expectWithinGasRow(relayerTx);
    },
    TIMEOUT,
  );

  // It empties the pot, so it runs after the corner case.
  it(
    `withdrawal at ${CORNER_RUNG.name}: the relayer defers on an empty pot and finalizes once the pot is funded`,
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const flow = withdrawalFlow('withdrawal after the pot is funded');
      const relayerTx = await executeAfterRefill(rollupSetup, relayer, flow, CORNER_RUNG, {
        emptyPot: async () => {
          await waitForL1(
            l1Client,
            await l1Client.writeContract({
              address: portal.stablecoinWithdrawalExecutor.subsidy.toString() as Address,
              abi: StablecoinWithdrawalSubsidyAbi,
              functionName: 'defund',
            }),
          );
        },
        refillPot: async () => {
          await waitForL1(
            l1Client,
            await portal.token.write.mint(
              [portal.stablecoinWithdrawalExecutor.subsidy.toString(), SUBSIDY_POT],
              PINNED_BASE_FEE_TX_FEES,
            ),
          );
        },
      });
      expectExecutedOnTheSubsidy(relayerTx, WALLET_TIP);
    },
    TIMEOUT,
  );
});
