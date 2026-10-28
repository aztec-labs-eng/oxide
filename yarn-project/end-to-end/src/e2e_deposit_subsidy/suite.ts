import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec-labs/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { StubPasskeySigner } from '@oxide/deploy-lib/passkey_test_account/index.js';
import {
  DepositSubsidyAbi,
  type ForwardingTableIntentFees,
  SipaIntent,
  type UserRecordArg,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  setUserRecord,
  signK1UserOpHash,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { buildAddPasskeySipa, buildAddPasskeySweep } from '@oxide/oxide-client/add_passkey.js';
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
  type DeployedIdentityL1,
  deployDepositL1,
  deployIdentityL1,
  depositToken,
  findSweepReceipts,
  prepareSipa,
} from '../test_utils/deposit/deposit_l1.js';
import {
  CREDENTIAL_ID,
  DomainNonces,
  ENCRYPTED_WALLET_KEY,
  type IdentityContracts,
  SECP256K1_G,
  deployNamedAccount,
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
import { privateR1KeyToPublicKey } from '../utils.js';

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
 * is about 100 times what the whole ladder can draw, so it never binds.
 */
const SUBSIDY = {
  targetRelayerProfit: BigInt(PRODUCTION_POLICY.targetRelayerProfit),
  maxSubsidyPerOperation: BigInt(PRODUCTION_POLICY.maxSubsidyPerOperation),
  minCreditedAmount: BigInt(PRODUCTION_POLICY.minCreditedAmount),
};
const SUBSIDY_POT = 10_000n * TOKEN;

type SeedIntentFees = Record<'sweepTip' | 'beneficiaryFee', string>;
/** The fees of the DAI row of the v6-prod forwarding table seed, for each intent that the row routes. */
const PRODUCTION_DAI_ROW: Record<'deposit' | 'registration' | 'add_passkey', SeedIntentFees> = readRootJson(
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
  productionFees(SipaIntent.AddPasskey, PRODUCTION_DAI_ROW.add_passkey),
];
const sweepTipOf = (intent: SipaIntent): bigint => TABLE_INTENTS.find(fees => fees.intent === intent)!.sweepTip;

/**
 * The target corner of the subsidy proof check (`l1-contracts/proofs/subsidies/subsidy_specs/flows.py`): a 5 gwei
 * base fee and ETH at $5,000. A flow that is live there with a 1 token-wei margin, at the gas bounds of its gas row, is
 * live at every lower gas price and ETH price.
 */
export const CORNER_RUNG: GasRung = {
  name: 'the target corner (5 gwei, ETH $5,000)',
  baseFeeWei: parseGwei('5'),
  step: 'hold',
  ethUsd: 5_000n,
};
/** A gas row of the subsidy proof check (`l1-contracts/proofs/subsidies/gas.json`), for one execution variant. */
interface GasRow {
  tier: string;
  /** An upper bound on the `gasToCover` that the relayer sends. */
  coverGas: number;
  /** An upper bound on `gasToCover` less the gas that the subsidy prices. */
  unpricedGas: number;
}
const GAS_ROWS: Record<string, GasRow> = readRootJson('l1-contracts/proofs/subsidies/gas.json').rows;
/** The ladder's 5 gwei rung, at the ladder's ETH price. */
export const FIVE_GWEI_RUNG = GAS_LADDER.find(({ name }) => name === '5 gwei')!;
/** The subsidy case's condition. At 5 gwei the relayer's floor for a first sweep is about 5.5 to 7 tokens. */
const SUBSIDY_CASE_RUNG = FIVE_GWEI_RUNG;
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

/** The kinds of sweep that the deposit subsidy pays for. */
export type SweepFlow = 'deposit, first sweep' | 'deposit, resweep' | 'registration' | 'add passkey';
/** What the user pays the relayer in a sweep of each flow: the sweep tip of its intent. */
const SHARES: Record<SweepFlow, bigint> = {
  'deposit, first sweep': sweepTipOf(SipaIntent.Deposit),
  'deposit, resweep': sweepTipOf(SipaIntent.Deposit),
  registration: sweepTipOf(SipaIntent.Registration),
  'add passkey': sweepTipOf(SipaIntent.AddPasskey),
};
/** The profit that the subsidy adds to the priced gas in a sweep of `flow`: its target profit, at most the fee. */
function profitOf(flow: SweepFlow): bigint {
  return SUBSIDY.targetRelayerProfit < SHARES[flow] ? SUBSIDY.targetRelayerProfit : SHARES[flow];
}
/**
 * The most gas that `DepositSubsidy` prices for one sweep: the registration ceiling, the deploy allowance, the USDT hop
 * and a fresh balance.
 */
const MAX_PRICED_GAS = 810_000n + 82_000n + 136_000n + 17_100n;
/**
 * The ladder of the deposit suites: `GAS_LADDER`, with the quiet rung at ETH $1,000. At that price no sweep that the
 * subsidy prices costs more than a fee less its profit, so the quiet rung decides for each flow whether the subsidy pays.
 */
export const DEPOSIT_LADDER: GasRung[] = GAS_LADDER.map(rung =>
  rung.belowSubsidyRange ? { ...rung, ethUsd: 1_000n } : rung,
);
/**
 * Whether the subsidy pays for a sweep of `flow` at `rung`. Above the quiet rung it pays. At the quiet rung it pays only
 * when the profit is the whole fee, because the subsidy then pays any gas cost above zero. Otherwise the gas cost of the
 * largest sweep, at the most that the subsidy prices a unit of gas, must stay at or under the fee less the profit.
 */
function subsidyPaysFor(flow: SweepFlow, rung: GasRung): boolean {
  if (!rung.belowSubsidyRange || profitOf(flow) >= SHARES[flow]) {
    return true;
  }
  const maxGasCost = MAX_PRICED_GAS * (rung.baseFeeWei + MAX_PRIORITY_FEE_WEI) * rungEthUsd(rung);
  if (maxGasCost > SHARES[flow] - profitOf(flow)) {
    throw new Error(`${rung.name} cannot tell whether the subsidy pays for a ${flow}: lower its ETH price`);
  }
  return false;
}
/**
 * The chain-checked gas row of each flow, and the rung that checks it. A deposit sweep checks its row at
 * {@link CORNER_RUNG}. A registration is not live at the target corner (OX-2320), so it checks its row at
 * {@link FIVE_GWEI_RUNG}, where the e2e registration is live. The proof check does not extend that rung to the row.
 */
export const GAS_ROW_CHECKS: Partial<Record<SweepFlow, { row: string; rung: GasRung }>> = {
  'deposit, first sweep': { row: 'daiDepositFirstSweep', rung: CORNER_RUNG },
  'deposit, resweep': { row: 'daiDepositResweep', rung: CORNER_RUNG },
  registration: { row: 'daiRegistrationFirstSweep', rung: FIVE_GWEI_RUNG },
};
/** Whether a sweep of `flow` at `rung` checks the flow's gas row. */
const checksGasRow = (flow: SweepFlow, rung: GasRung): boolean => GAS_ROW_CHECKS[flow]?.rung === rung;
/** What one rung of each flow funds its SIPAs with. A resweep funds its seed's first sweep too. */
const FUNDING: Record<SweepFlow, bigint> = {
  'deposit, first sweep': DEPOSIT_AMOUNT,
  'deposit, resweep': 2n * DEPOSIT_AMOUNT,
  registration: REGISTRATION_DEPOSIT,
  'add passkey': DEPOSIT_AMOUNT,
};

/**
 * A deposit gas ladder: with the production deposit subsidy config and forwarding table fees, and a funded pot, a
 * profitable relayer executes each sweep of `flows` at each of its rungs. The flows are the kinds of sweep that the
 * subsidy pays for: a plain deposit's first sweep and its resweep, a registration, and a passkey addition. The sweep pays
 * its fixed fee, and the subsidy tops the fee up to the gas it prices plus its margin. The relayer runs at the
 * production floor.
 *
 * Each flow runs every rung of {@link DEPOSIT_LADDER}, or the rungs that `rungs` gives for it. At the rung of
 * {@link GAS_ROW_CHECKS}, the sweep also checks its gas row (see `expectWithinGasRow`).
 *
 * With `withSubsidyCases`, the suite also runs the subsidy case before the rungs and the empty-pot case after them. Both
 * are a deposit's first sweep at the 5 gwei rung, whatever `flows` holds.
 *
 * The chain is pipelined, so the sequencer keeps producing L1 blocks through every rung.
 */
export function describeDepositSubsidy(
  suiteName: string,
  flows: SweepFlow[],
  {
    withSubsidyCases,
    rungs: rungsOf = {},
  }: { withSubsidyCases: boolean; rungs?: Partial<Record<SweepFlow, GasRung[]>> },
): void {
  describe(suiteName, () => {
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
    let identity: DeployedIdentityL1;
    let identityContracts: IdentityContracts;
    /** The record of every add-passkey owner before its passkey addition. */
    let addPasskeyRecord: UserRecordArg;
    let broadcaster: BroadcasterContract;
    let recipient: AztecAddress;
    let recoveryCommitment: Fr;
    let rollupVersion: bigint;
    let token: ReturnType<typeof depositToken>;
    let relayer: RelayerHarness;
    let ladderRelayer: LadderRelayer;
    /** Deposit SIPAs that a first sweep already settled, one for each resweep rung. */
    const sweptSipas: { sipa: Address; intentData: Hex }[] = [];
    /** Accounts that own a name and a record, one for each add-passkey rung. */
    const addPasskeyOwners: Awaited<ReturnType<typeof deployNamedAccount>>[] = [];
    let registrations = 0;

    const rungs = flows.flatMap(flow =>
      (rungsOf[flow] ?? DEPOSIT_LADDER).map(rung => ({
        flow,
        rung,
        expectation: checksGasRow(flow, rung)
          ? 'a profitable relayer executes the sweep within its gas row'
          : 'a profitable relayer executes the sweep',
      })),
    );
    /** What every rung, the subsidy case and the empty-pot case fund their SIPAs with. */
    const mintAmount =
      rungs.reduce((sum, { flow }) => sum + FUNDING[flow], 0n) + (withSubsidyCases ? 2n * DEPOSIT_AMOUNT : 0n);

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
          const { sipa, intentData } = sweptSipas.shift()!;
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
        case 'add passkey': {
          const { bootstrap, owner } = addPasskeyOwners.shift()!;
          const addition = await buildAddPasskeySipa(l1PublicClient, {
            sipaFactory: l1.sipaFactory,
            implementation: identity.addPasskeySIPAImplementation,
            forwardingTable: l1.forwardingTable,
            metadataRegistry: l1.accountMetadataRegistry,
            namePortal: identity.namePortal,
            rollupVersion,
            owner,
            record: addPasskeyRecord,
            recipient,
            add: {
              passkey: privateR1KeyToPublicKey(StubPasskeySigner.random().privateScalar),
              credentialId: CREDENTIAL_ID,
              encryptedWalletKey: ENCRYPTED_WALLET_KEY,
            },
          });
          await waitForL1(l1Client, await token.write.transfer([addition.sipa, DEPOSIT_AMOUNT]));
          const signature = await signK1UserOpHash(bootstrap, addition.userOpHash);
          const operation = buildAddPasskeySweep(addition, signature, {
            sipaFactory: l1.sipaFactory,
            token: l1.token,
            operationExecutor: l1.operationExecutor,
            depositSubsidy: l1.depositSubsidy,
            condition: L1OperationCondition.immediate(),
          });
          return { sipa: addition.sipa, operation };
        }
      }
    };

    /**
     * A sweep of `flow`, broadcast on L2 and stored by the relayer. Its relayer transaction is the relayer's sweep of
     * its SIPA.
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
      // profit is at most the fee. The subsidy prices no more gas than the relayer transaction used, at no more than
      // the gas price it paid, so the bound holds against the receipt's cost.
      expectSubsidyBound: (relayerTx, ethUsdAnswer) => {
        const share = SHARES[flow];
        const cost = gasCostOf(relayerTx, ethUsdAnswer) + profitOf(flow);
        expect(relayerTx.subsidyPaid).toBeLessThanOrEqual(cost > share ? cost - share : 0n);
      },
      // With a profit of at least the fee, the subsidy pays the priced gas, so it pays at every rung. With a smaller
      // profit, the priced gas must cost more than the fee less the profit. The suite expects that at every rung but
      // the quiet one.
      subsidyPaysAt: rung => subsidyPaysFor(flow, rung),
    });

    /**
     * Expects `relayerTx`, a sweep of `flow` at the rung of {@link GAS_ROW_CHECKS}, to hold the premises of the subsidy
     * proof check on this chain:
     *
     * - The transaction ran at the rung: the base fee of its block is the rung's, and it paid at most
     *   `MAX_PRIORITY_FEE_WEI` on top. Each block's base fee is pinned once the block before it is mined, so the check
     *   reads the receipt.
     * - The `gasToCover` that the relayer sent is at most the `coverGas` of the flow's gas row.
     * - The payout is at least what the executor requires plus 1 token-wei, the margin of the corner check.
     * - The gas that the subsidy did not price is at most the `unpricedGas` of the gas row. At a whole-dollar ETH price
     *   the subsidy's gas cost is the priced gas times the gas price times that price, with no rounding, so the subsidy
     *   gives the priced gas back exactly.
     */
    const expectWithinGasRow = (flow: SweepFlow, relayerTx: RelayerTransaction) => {
      const check = GAS_ROW_CHECKS[flow];
      if (!check) {
        throw new Error(`${flow} has no gas row to check`);
      }
      const row = GAS_ROWS[check.row];
      expect(row.tier).toBe('chain-checked');
      const { baseFeePerGas, gasToCover, tokenWeiPerEth, payout, subsidyPaid } = relayerTx;
      const txGasPrice = relayerTx.receipt.effectiveGasPrice;

      expect(baseFeePerGas).toBe(check.rung.baseFeeWei);
      expect(txGasPrice).toBeGreaterThanOrEqual(baseFeePerGas);
      expect(txGasPrice).toBeLessThanOrEqual(baseFeePerGas + MAX_PRIORITY_FEE_WEI);
      expect(tokenWeiPerEth).toBe(rungEthUsd(check.rung) * WEI_PER_ETH);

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
        `${flow} at ${check.rung.name}: gasToCover ${gasToCover} (coverGas ${row.coverGas}), priced gas ${pricedGas}, ` +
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
      token = depositToken(l1Client, l1.token);
      // A live portal holds other users' funds, so a sweep does not write a new portal balance. The sweep gas ceilings
      // do not cover that write.
      await waitForL1(l1Client, await token.write.mint([l1.portal, DEPOSIT_AMOUNT]));
      identity = await deployIdentityL1(l1Client, l1PublicClient, l1, {
        aztecRegistry: deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
        terms: REGISTRATION_TERMS,
      });
      identityContracts = {
        nameRegistry: l1.nameRegistry,
        accountMetadataRegistry: l1.accountMetadataRegistry,
        sipaFactory: l1.sipaFactory,
        accountFactory: identity.accountFactory,
      };
      addPasskeyRecord = {
        l2Address: accounts[0].toString() as Hex,
        rollupVersion,
        publicKey: SECP256K1_G,
        resolverOperator: l1.resolverOperator,
      };

      // Before the relayer starts and the gate closes: a resweep needs a SIPA that a first sweep settled, and a passkey
      // addition needs an owner with a name and a record. These owners have no auth key, so they sign with their
      // bootstrap key.
      // The rollup's L1 runs Prague, which has no P-256 precompile, so a passkey would verify in Solidity and overstate a
      // mainnet passkey addition's gas.
      for (const { flow } of rungs) {
        if (flow === 'deposit, resweep') {
          sweptSipas.push(await seedSweptSipa());
        }
        if (flow === 'add passkey') {
          const named = await deployNamedAccount(l1Client, l1PublicClient, {
            contracts: identityContracts,
            domainOwner,
            nonce: domainNonces.take(),
            name: `ladder-add-passkey-${addPasskeyOwners.length}.oxide.eth`,
          });
          // The domain owner is the registration controller, so it can write the record.
          await setUserRecord(l1Client, l1PublicClient, l1.accountMetadataRegistry, named.owner, addPasskeyRecord);
          addPasskeyOwners.push(named);
        }
      }
      await updateRegistrationController(l1Client, l1PublicClient, l1.nameRegistry, identity.registrationController);
      // The seeds drew nothing from the pot, so it still holds a rung's bound for every rung and case.
      expect(await token.read.balanceOf([l1.depositSubsidy])).toBeGreaterThan(
        BigInt(rungs.length + (withSubsidyCases ? 2 : 0)) * RUNG_SUBSIDY_BOUND,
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

    // The gate defers every operation between rungs. A failed rung's sweep stays pending, and a later rung can execute
    // it too, so each rung finds its relayer transaction by its own SIPA.
    afterEach(() => closeGate(rollupSetup));

    if (withSubsidyCases) {
      // A fee below the relayer's floor that the subsidy lifts over it. The relayer executes it only if it counts the
      // subsidy in the payout it quotes.
      it(
        `deposit, first sweep at ${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`,
        async () => {
          const flow = sweepFlow('deposit, first sweep');
          const relayerTx = await executeAtRung(rollupSetup, ladderRelayer, flow, SUBSIDY_CASE_RUNG);
          expectExecutedOnTheSubsidy(relayerTx, SHARES['deposit, first sweep']);
        },
        TIMEOUT,
      );
    }

    it.each(rungs)(
      '$flow at $rung.name: $expectation',
      async ({ flow, rung }) => {
        const relayerTx = await executeAtRung(rollupSetup, ladderRelayer, sweepFlow(flow), rung);
        if (checksGasRow(flow, rung)) {
          expectWithinGasRow(flow, relayerTx);
        }
      },
      TIMEOUT,
    );

    if (withSubsidyCases) {
      // It empties the pot, so it runs after the rungs.
      it(
        `deposit, first sweep at ${SUBSIDY_CASE_RUNG.name}: the relayer defers on an empty pot and executes once the ` +
          'pot is funded',
        async () => {
          const pot = await token.read.balanceOf([l1.depositSubsidy]);
          const relayerTx = await executeAfterRefill(
            rollupSetup,
            ladderRelayer,
            sweepFlow('deposit, first sweep'),
            SUBSIDY_CASE_RUNG,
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
                await waitForL1(
                  l1Client,
                  await token.write.transfer([l1.depositSubsidy, pot], PINNED_BASE_FEE_TX_FEES),
                );
              },
            },
          );
          expectExecutedOnTheSubsidy(relayerTx, SHARES['deposit, first sweep']);
        },
        TIMEOUT,
      );
    }
  });
}
