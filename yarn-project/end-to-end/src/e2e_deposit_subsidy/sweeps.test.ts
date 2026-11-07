import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec-labs/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  DepositSubsidyAbi,
  type ForwardingTableIntentFees,
  SipaIntent,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { WEI_PER_ETH, gasCostInToken } from '@oxide/oxide-client/l1_operation_quote.js';
import type { RegisteredTeeSigner } from '@oxide/oxide-client/types.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { type Address, type Hex, type PublicClient, bytesToHex, createPublicClient, http, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type DeployedDepositL1,
  deployDepositL1,
  deployIdentityL1,
  depositToken,
  findSweepReceipts,
  prepareSipa,
} from '../test_utils/deposit/deposit_l1.js';
import {
  DomainNonces,
  type IdentityContracts,
  prepareRegistrationSipa,
} from '../test_utils/deposit/identity_sweeps.js';
import {
  GAS_LADDER,
  type GasRung,
  type LadderFlow,
  type LadderRelayer,
  RUNG_SUBSIDY_BOUND,
  closeGate,
  executeAfterRefill,
  executeAtRung,
  expectExecutedOnTheSubsidy,
  rungEthUsd,
} from '../test_utils/gas_ladder.js';
import { PINNED_BASE_FEE_TX_FEES } from '../test_utils/l1/gas.js';
import { expectContractCode, getL1PrivateKey, getL1RpcUrl, waitForL1 } from '../test_utils/l1/l1.js';
import { type RelayerTransaction, gasCostOf } from '../test_utils/l1/relayer_transaction.js';
import { RelayerHarness, relayerDeploymentAt } from '../test_utils/relayer_harness.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;
const TOKEN = 10n ** 18n;
/**
 * What a plain deposit funds its SIPA with. What it credits after the sweep tip and the beneficiary fee must reach the
 * subsidy's minimum.
 */
const DEPOSIT_AMOUNT = 2n * TOKEN;

/** Reads the JSON file at `path`, relative to the repository root. */
function readRootJson(path: string) {
  return JSON.parse(readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8'));
}

/** The deposit policy of the v6-prod DAI bridge seed. */
const PRODUCTION_POLICY: Record<'targetRelayerProfit' | 'maxSubsidyPerOperation' | 'minCreditedAmount', string> =
  readRootJson('environments/deployments/seeds/v6-prod/bridges/brg-dai-v6.json').policies.deposits;
/**
 * The deposit subsidy config of v6-prod, read from its seed, so a rung shows whether production is live there. The pot
 * is about 100 times what the suite can draw, so it never binds.
 */
const SUBSIDY = {
  targetRelayerProfit: BigInt(PRODUCTION_POLICY.targetRelayerProfit),
  maxSubsidyPerOperation: BigInt(PRODUCTION_POLICY.maxSubsidyPerOperation),
  minCreditedAmount: BigInt(PRODUCTION_POLICY.minCreditedAmount),
};
const SUBSIDY_POT = 10_000n * TOKEN;

type SeedIntentFees = Record<'sweepTip' | 'beneficiaryFee', string>;
/** The fees of the DAI row of the v6-prod forwarding table seed, for each intent that the suite sweeps. */
const PRODUCTION_DAI_ROW: Record<'deposit' | 'registration', SeedIntentFees> = readRootJson(
  'environments/deployments/seeds/v6-prod/forwarding-tables/ftb-v6.json',
).rows.dai.intents;
const productionFees = (intent: SipaIntent, fees: SeedIntentFees): ForwardingTableIntentFees => ({
  intent,
  sweepTip: BigInt(fees.sweepTip),
  beneficiaryFee: BigInt(fees.beneficiaryFee),
});
/** The fees of the suite's forwarding table: those of the production DAI row. */
const TABLE_INTENTS: ForwardingTableIntentFees[] = [
  productionFees(SipaIntent.Deposit, PRODUCTION_DAI_ROW.deposit),
  productionFees(SipaIntent.Registration, PRODUCTION_DAI_ROW.registration),
];
const sweepTipOf = (intent: SipaIntent): bigint => TABLE_INTENTS.find(fees => fees.intent === intent)!.sweepTip;

/**
 * The target corner of the subsidy check (`l1-contracts/subsidy-check/flows.py`): a 5 gwei base fee and ETH at $5,000.
 * The check tests each flow there with a 1 token-wei margin, at the gas bounds of its gas row. A written argument and
 * the sampled quote property tests extend that to every lower gas price and ETH price.
 */
const CORNER_RUNG: GasRung = {
  name: 'the target corner (5 gwei, ETH $5,000)',
  baseFeeWei: parseGwei('5'),
  step: 'hold',
  ethUsd: 5_000n,
};
/** The ladder's 5 gwei rung, at the ladder's ETH price. */
const FIVE_GWEI_RUNG = GAS_LADDER.find(({ name }) => name === '5 gwei')!;
/** A rung below the ladder's 1 gwei rung, at the ladder's ETH price, where the subsidy still pays a share. */
const HALF_GWEI_RUNG: GasRung = { name: '0.5 gwei', baseFeeWei: parseGwei('0.5'), step: 'hold' };
/** The v6-prod sweep gas ceilings, from its seed, so that the suite's subsidy prices a sweep as production does. */
const SEED_CEILINGS: Record<'deposit' | 'registration' | 'add_passkey', string> = readRootJson(
  'environments/deployments/seeds/v6-prod/name-cores/nc-v6.json',
).deployment.sweepGasCeilings;
const PRODUCTION_CEILINGS: { intent: SipaIntent; gas: bigint }[] = [
  { intent: SipaIntent.Deposit, gas: BigInt(SEED_CEILINGS.deposit) },
  { intent: SipaIntent.Registration, gas: BigInt(SEED_CEILINGS.registration) },
  { intent: SipaIntent.AddPasskey, gas: BigInt(SEED_CEILINGS.add_passkey) },
];
/** A gas row of the subsidy check (`l1-contracts/subsidy-check/gas.json`), for one execution variant. */
interface GasRow {
  /** An upper bound on the `gasToCover` that the relayer sends. */
  coverGas: number;
  /** An upper bound on `gasToCover` less the gas that the subsidy prices. */
  unpricedGas: number;
}
const GAS_ROWS: Record<string, GasRow> = readRootJson('l1-contracts/subsidy-check/gas.json').rows;
/**
 * The registration terms of every deployment env: of the 5-token fee, the registration SIPA's sweep fee of 0.5 goes to
 * the relayer and the rest to the allowlisted beneficiary.
 */
const REGISTRATION_TERMS = {
  min: 95n * 10n ** 17n,
  fee: 5n * TOKEN,
  beneficiary: '0x00000000000000000000000000000000000d8190' as Address,
};
/** A registration deposit: the controller's minimum and fee, and a credit that reaches the subsidy's minimum. */
const REGISTRATION_DEPOSIT = REGISTRATION_TERMS.min + REGISTRATION_TERMS.fee + TOKEN;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';

/** The kinds of sweep that the deposit subsidy pays for on mainnet. */
type SweepFlow = 'deposit, first sweep' | 'deposit, resweep' | 'registration';
/** What the user pays the relayer in a sweep of each flow: the sweep tip of its intent. */
const SHARES: Record<SweepFlow, bigint> = {
  'deposit, first sweep': sweepTipOf(SipaIntent.Deposit),
  'deposit, resweep': sweepTipOf(SipaIntent.Deposit),
  registration: sweepTipOf(SipaIntent.Registration),
};
/** The profit that the subsidy adds to the priced gas in a sweep of `flow`: its target profit, at most the fee. */
function profitOf(flow: SweepFlow): bigint {
  return SUBSIDY.targetRelayerProfit < SHARES[flow] ? SUBSIDY.targetRelayerProfit : SHARES[flow];
}
/**
 * The one rung of each flow, and the gas row that it checks: the highest rung at which the gas row is live with the
 * v6-prod config. The resweep runs at {@link CORNER_RUNG}. With the v6-prod DAI config, the first sweep is not live at
 * the corner (OX-2405), so it runs at {@link FIVE_GWEI_RUNG}. The registration is not live at 1 gwei (OX-2320,
 * OX-2405), so it runs at {@link HALF_GWEI_RUNG}. A rung below the corner shows that the sweep is within its gas row
 * and live there, not that the gas row is live at the target.
 */
const CASES: { flow: SweepFlow; row: string; rung: GasRung }[] = [
  { flow: 'deposit, first sweep', row: 'daiDepositFirstSweep', rung: FIVE_GWEI_RUNG },
  { flow: 'deposit, resweep', row: 'daiDepositResweep', rung: CORNER_RUNG },
  { flow: 'registration', row: 'daiRegistrationFirstSweep', rung: HALF_GWEI_RUNG },
];
/** What the case of each flow funds its SIPAs with. A resweep funds its seed's first sweep too. */
const FUNDING: Record<SweepFlow, bigint> = {
  'deposit, first sweep': DEPOSIT_AMOUNT,
  'deposit, resweep': 2n * DEPOSIT_AMOUNT,
  registration: REGISTRATION_DEPOSIT,
};

/**
 * The deposit subsidy on chain: with the production deposit subsidy config and forwarding table fees, and a funded pot,
 * a relayer at the production floor executes one sweep of each mainnet flow at the rung of {@link CASES}. The sweep
 * pays its fixed fee, and the subsidy tops the fee up to the gas it prices plus its margin.
 *
 * The subsidy check tests each mainnet flow at its target corner, at the gas bounds that a fork test pins, and its
 * quote property tests sample lower gas and ETH prices. It also settles each flow on a mainnet fork through the
 * relayer's cover rule. Each case here checks the premises of the gas rows on a real chain (see `expectWithinGasRow`),
 * for three of the rows.
 * `e2e_relayer_floor` tests the relayer's floor decisions on withdrawals with no subsidy. Two decisions rest on the
 * subsidy, and this suite tests them: each case executes only because the relayer's quote counts the subsidy, and the
 * funding recovery case defers a sweep on an empty pot and executes it once the pot is funded.
 *
 * The chain is pipelined, so the sequencer keeps producing L1 blocks through every case.
 */
describe('e2e_deposit_subsidy/sweeps', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);
  // `RollupSetup` makes the direct-write account the deployer, so it is the NameRegistry's domain owner.
  const domainOwner = privateKeyToAccount(getL1PrivateKey(L1_DIRECT_WRITE_ACCOUNT_INDEX));
  const domainNonces = new DomainNonces();

  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let l1PublicClient: PublicClient;
  let l1: DeployedDepositL1;
  let identityContracts: IdentityContracts;
  let broadcaster: BroadcasterContract;
  let recipient: AztecAddress;
  let recoveryCommitment: Fr;
  let rollupVersion: bigint;
  let token: ReturnType<typeof depositToken>;
  let relayer: RelayerHarness;
  let ladderRelayer: LadderRelayer;
  /** A deposit SIPA that a first sweep already settled, for the resweep. */
  let sweptSipa: { sipa: Address; intentData: Hex };
  let registrations = 0;

  /** What every case and the funding recovery case fund their SIPAs with. */
  const mintAmount = CASES.reduce((sum, { flow }) => sum + FUNDING[flow], 0n) + FUNDING['deposit, first sweep'];

  jest.setTimeout(TIMEOUT);

  /** A new deposit SIPA for `recipient`, and the arguments that deploy it. */
  const newDepositSipa = async () => {
    const { sipa, intentHash, intentData } = await prepareSipa(l1PublicClient, l1, {
      recipient,
      recoveryCommitment,
      rollupVersion,
    });
    const deployArgs = {
      implementation: l1.depositSIPAImplementation,
      intentHash,
      recoveryCommitment: recoveryCommitment.toString() as Hex,
      rollupVersion,
      resweepable: true,
      forwardingTable: l1.forwardingTable,
    };
    return { sipa, intentData, deployArgs };
  };

  /** A sweep of `sipa` through the deposit subsidy, paying `relayer`. */
  const sweepArgsFor = (intentData: Hex, relayerArg: Address) => ({
    token: l1.token,
    relayer: relayerArg,
    intentData,
    proofs: '0x' as Hex,
  });

  /**
   * A deposit SIPA that a first sweep already settled. The first sweep is a direct, permissionless call that pays this
   * suite's account the fee. It is not a relayer transaction, so it draws nothing from the pot.
   */
  const seedSweptSipa = async () => {
    const { sipa, intentData, deployArgs } = await newDepositSipa();
    await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
    const firstSweep = buildSipaDeployAndSweepOperation({
      sipa,
      sipaFactory: l1.sipaFactory,
      intent: SipaIntent.Deposit,
      deployArgs,
      sweepArgs: sweepArgsFor(intentData, l1Client.account.address),
      depositSubsidy: l1.depositSubsidy,
      payoutToken: l1.token,
      condition: L1OperationCondition.immediate(),
    });
    await waitForL1(
      l1Client,
      await l1Client.sendTransaction({ to: l1.depositSubsidy, data: bytesToHex(firstSweep.calldata) }),
    );
    await expectContractCode(l1Client, sipa);
    expect(await token.read.balanceOf([sipa])).toBe(0n);
    return { sipa, intentData };
  };

  /** Funds a new SIPA of `flow` the way a payer does, and builds the sweep that the relayer executes. */
  const prepareSweep = async (flow: SweepFlow): Promise<{ sipa: Address; operation: BroadcastL1Operation }> => {
    const subsidyAndPayout = {
      depositSubsidy: l1.depositSubsidy,
      payoutToken: l1.token,
      condition: L1OperationCondition.immediate(),
    };
    switch (flow) {
      case 'deposit, first sweep': {
        const { sipa, intentData, deployArgs } = await newDepositSipa();
        await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
        const operation = buildSipaDeployAndSweepOperation({
          sipa,
          sipaFactory: l1.sipaFactory,
          intent: SipaIntent.Deposit,
          deployArgs,
          sweepArgs: sweepArgsFor(intentData, l1.operationExecutor),
          ...subsidyAndPayout,
        });
        return { sipa, operation };
      }
      case 'deposit, resweep': {
        const { sipa, intentData } = sweptSipa;
        await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
        const operation = buildSipaSweepOperation({
          sipa,
          sweepArgs: sweepArgsFor(intentData, l1.operationExecutor),
          ...subsidyAndPayout,
        });
        return { sipa, operation };
      }
      case 'registration': {
        const registration = await prepareRegistrationSipa(l1PublicClient, {
          chainId: l1Client.chain.id,
          contracts: identityContracts,
          domainOwner,
          nonce: domainNonces.take(),
          implementation: l1.registrationSIPAImplementation,
          forwardingTable: l1.forwardingTable,
          resolverOperator: l1.resolverOperator,
          depositSubsidy: l1.depositSubsidy,
          operationExecutor: l1.operationExecutor,
          token: l1.token,
          recoveryCommitment,
          rollupVersion,
          recipient,
          name: `ladder-registration-${registrations++}.oxide.eth`,
          fee: REGISTRATION_TERMS.fee,
          beneficiary: REGISTRATION_TERMS.beneficiary,
        });
        await waitForL1(l1Client, await token.write.transfer([registration.sipa, REGISTRATION_DEPOSIT]));
        return { sipa: registration.sipa, operation: registration.operation };
      }
    }
  };

  /**
   * A sweep of `flow`, broadcast on L2 and stored by the relayer. Its relayer transaction is the relayer's sweep of its
   * SIPA.
   */
  const sweepFlow = (flow: SweepFlow): LadderFlow => ({
    name: flow,
    token: l1.token,
    share: SHARES[flow],
    subsidy: EthAddress.fromString(l1.depositSubsidy),
    potBalance: () => token.read.balanceOf([l1.depositSubsidy]),
    prepare: async () => {
      const { sipa, operation } = await prepareSweep(flow);
      const operationId = computeL1OperationId(operation);
      await broadcastL1Operation(broadcaster, operation).send({ from: recipient });
      // The gate defers the sweep once the relayer stores it.
      await relayer.waitForOperation(operationId);
      return {
        operationId,
        relayerTransactionHash: async () => {
          const receipts = (await findSweepReceipts(l1Client, l1.token, sipa)).filter(
            ({ from }) => from.toLowerCase() === relayerAddress.toString().toLowerCase(),
          );
          expect(receipts).toHaveLength(1);
          return receipts[0].transactionHash;
        },
      };
    },
    // The subsidy is the priced gas plus the profit, less the fee, and it pays nothing when that is not positive. The
    // profit is at most the fee. The subsidy prices no more gas than the relayer transaction used, at no more than the
    // gas price it paid, so the bound holds against the receipt's cost.
    expectSubsidyBound: (relayerTx, ethUsdAnswer) => {
      const share = SHARES[flow];
      const cost = gasCostOf(relayerTx, ethUsdAnswer) + profitOf(flow);
      expect(relayerTx.subsidyPaid).toBeLessThanOrEqual(cost > share ? cost - share : 0n);
    },
  });

  /**
   * Expects `relayerTx`, the sweep of a case, to hold the premises of the subsidy check's gas rows on this chain:
   *
   * - The transaction ran at the rung: the base fee of its block is the rung's, and it paid at most
   *   `MAX_PRIORITY_FEE_WEI` on top. Each block's base fee is pinned once the block before it is mined, so the check
   *   reads the receipt.
   * - The `gasToCover` that the relayer sent is at most the `coverGas` of the flow's gas row.
   * - The payout is at least what the executor requires plus 1 token-wei, the margin of the corner check.
   * - The gas that the subsidy did not price is at most the `unpricedGas` of the gas row. At a whole-dollar ETH price the
   *   subsidy's gas cost is the priced gas times the gas price times that price, with no rounding, so the subsidy gives
   *   the priced gas back exactly.
   */
  const expectWithinGasRow = ({ flow, row: rowName, rung }: (typeof CASES)[number], relayerTx: RelayerTransaction) => {
    const row = GAS_ROWS[rowName];
    const { baseFeePerGas, gasToCover, tokenWeiPerEth, payout, subsidyPaid } = relayerTx;
    const txGasPrice = relayerTx.receipt.effectiveGasPrice;

    expect(baseFeePerGas).toBe(rung.baseFeeWei);
    expect(txGasPrice).toBeGreaterThanOrEqual(baseFeePerGas);
    expect(txGasPrice).toBeLessThanOrEqual(baseFeePerGas + MAX_PRIORITY_FEE_WEI);
    expect(tokenWeiPerEth).toBe(rungEthUsd(rung) * WEI_PER_ETH);

    expect(gasToCover).toBeLessThanOrEqual(BigInt(row.coverGas));
    expect(payout).toBeGreaterThanOrEqual(gasCostInToken(gasToCover, txGasPrice, tokenWeiPerEth) + 1n);

    // The cap and the pot do not bind, so the subsidy is the gas cost plus the profit, less the fee.
    expect(subsidyPaid).toBeGreaterThan(0n);
    expect(subsidyPaid).toBeLessThan(SUBSIDY.maxSubsidyPerOperation);
    const subsidyGasPrice =
      txGasPrice < baseFeePerGas + MAX_PRIORITY_FEE_WEI ? txGasPrice : baseFeePerGas + MAX_PRIORITY_FEE_WEI;
    const gasCost = subsidyPaid + SHARES[flow] - profitOf(flow);
    const tokenWeiPerGas = subsidyGasPrice * tokenWeiPerEth;
    expect((gasCost * WEI_PER_ETH) % tokenWeiPerGas).toBe(0n);
    const pricedGas = (gasCost * WEI_PER_ETH) / tokenWeiPerGas;
    logger.info(
      `${flow} at ${rung.name}: gasToCover ${gasToCover} (coverGas ${row.coverGas}), priced gas ${pricedGas}, ` +
        `unpriced gas ${gasToCover - pricedGas} (unpricedGas ${row.unpricedGas})`,
    );
    expect(gasToCover - pricedGas).toBeLessThanOrEqual(BigInt(row.unpricedGas));
  };

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    l1Client = deployL1ContractsValues.l1Client;
    expect(domainOwner.address).toBe(l1Client.account.address);
    const readL1RpcUrl = getL1RpcUrl(rollupSetup);
    l1PublicClient = createPublicClient({ chain: l1Client.chain, transport: http(readL1RpcUrl), ccipRead: false });
    recipient = accounts[1];
    recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.fromString(l1Client.account.address));

    await deployMulticall3(l1Client, logger);
    await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);
    broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    l1 = await deployDepositL1(l1Client, {
      l1RpcUrl: readL1RpcUrl,
      broadcaster: broadcaster.address.toField(),
      priceFeed: rollupSetup.priceFeed,
      aztec: {
        registry: deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
        rollupVersion,
      },
      mintAmount,
      subsidy: SUBSIDY,
      subsidyBudget: SUBSIDY_POT,
      forwardingTableIntents: TABLE_INTENTS,
    });
    for (const { intent, gas } of PRODUCTION_CEILINGS) {
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: l1.depositSubsidy,
          abi: DepositSubsidyAbi,
          functionName: 'setSweepGasCeiling',
          args: [intent, gas],
        }),
      );
    }
    token = depositToken(l1Client, l1.token);
    // A live portal holds other users' funds, so a sweep does not write a new portal balance. The sweep gas ceilings do
    // not cover that write.
    await waitForL1(l1Client, await token.write.mint([l1.portal, DEPOSIT_AMOUNT]));
    const identity = await deployIdentityL1(l1Client, l1PublicClient, l1, {
      aztecRegistry: deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
      terms: REGISTRATION_TERMS,
    });
    identityContracts = {
      nameRegistry: l1.nameRegistry,
      accountMetadataRegistry: l1.accountMetadataRegistry,
      sipaFactory: l1.sipaFactory,
      accountFactory: identity.accountFactory,
    };

    // Before the relayer starts and the gate closes: a resweep needs a SIPA that a first sweep settled.
    sweptSipa = await seedSweptSipa();
    await updateRegistrationController(l1Client, l1PublicClient, l1.nameRegistry, identity.registrationController);
    // The seed drew nothing from the pot, so it still holds a rung's bound for every case and the funding recovery case.
    expect(await token.read.balanceOf([l1.depositSubsidy])).toBeGreaterThan(
      BigInt(CASES.length + 1) * RUNG_SUBSIDY_BOUND,
    );

    await closeGate(rollupSetup);
    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-relayer-deposit-economics-e2e-',
      relayerPrivateKey,
      deployment: relayerDeploymentAt(l1.portal, rollupSetup, {
        token: l1.token,
        nameRegistry: l1.nameRegistry,
        accountMetadataRegistry: l1.accountMetadataRegistry,
        sipaFactory: l1.sipaFactory,
        broadcaster: broadcaster.address.toString(),
        depositSubsidy: l1.depositSubsidy,
        operationExecutor: l1.operationExecutor,
      }),
      // Sweeps need no TEE signature.
      teeSigner: {} as RegisteredTeeSigner,
      config: {
        readL1RpcUrl,
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        disableSubmission: false,
        // The production profit policy: the fee and the subsidy have to cover the relayer's own gas.
        allowUnprofitable: false,
        l1OperationsPollIntervalMs: 2_000,
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
    ladderRelayer = {
      relayer: relayerAddress,
      executor: EthAddress.fromString(l1.operationExecutor),
      store: relayer.store,
      waitForDecision: (operationId, options) => relayer.waitForDecision(operationId, options),
    };
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  // The gate defers every operation between cases. A failed case's sweep stays pending, and a later case can execute it
  // too, so each case finds its relayer transaction by its own SIPA.
  afterEach(() => closeGate(rollupSetup));

  // The fee alone is below the relayer's floor at each rung, so the relayer executes the sweep only if the payout it
  // quotes counts the subsidy.
  it.each(CASES)(
    '$flow at $rung.name: a profitable relayer executes the sweep on the subsidy, within its gas row',
    async testCase => {
      const relayerTx = await executeAtRung(rollupSetup, ladderRelayer, sweepFlow(testCase.flow), testCase.rung);
      expectExecutedOnTheSubsidy(relayerTx, SHARES[testCase.flow]);
      expectWithinGasRow(testCase, relayerTx);
    },
    TIMEOUT,
  );

  // It empties the pot, so it runs after the cases. The withdrawal ladder's recovery case is red until the withdrawal
  // subsidy meters the withdrawal, so this is the case that shows the relayer recovers once a pot is funded again.
  it(
    `deposit, first sweep at ${FIVE_GWEI_RUNG.name}: the relayer defers on an empty pot and executes once the pot is funded`,
    async () => {
      const pot = await token.read.balanceOf([l1.depositSubsidy]);
      const relayerTx = await executeAfterRefill(
        rollupSetup,
        ladderRelayer,
        sweepFlow('deposit, first sweep'),
        FIVE_GWEI_RUNG,
        {
          emptyPot: async () => {
            await waitForL1(
              l1Client,
              await l1Client.writeContract({
                address: l1.depositSubsidy,
                abi: DepositSubsidyAbi,
                functionName: 'defund',
              }),
            );
          },
          refillPot: async () => {
            await waitForL1(l1Client, await token.write.transfer([l1.depositSubsidy, pot], PINNED_BASE_FEE_TX_FEES));
          },
        },
      );
      expectExecutedOnTheSubsidy(relayerTx, SHARES['deposit, first sweep']);
    },
    TIMEOUT,
  );
});
