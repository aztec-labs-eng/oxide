import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  DEPOSIT_SWEEP_FEE,
  SipaIntent,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  encodeDeploySIPA,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  type DeployedDepositL1,
  deployDepositL1,
  depositToken,
  findSweepReceipts,
  prepareSipa,
  setDepositSubsidyConfig,
} from './test_utils/deposit/deposit_l1.js';
import {
  GAS_LADDER,
  type GasRung,
  type LadderSettlement,
  closeGate,
  decideAtRung,
  expectProfitableSettlement,
  expectSettledOnTheSubsidy,
} from './test_utils/gas_ladder.js';
import { expectContractCode, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import { RelayerHarness, relayerDeploymentAt } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;
const TOKEN = 10n ** 18n;
/** What each rung deposits into its SIPA. What it credits after the 0.25 sweep fee must reach the subsidy's minimum. */
const DEPOSIT_AMOUNT = 2n * TOKEN;
/**
 * The deposit subsidy's margin, minimum fee, minimum credited amount and overhead gas in production. The cap and the pot
 * are about 100 times what the whole ladder can draw, so neither binds at a rung.
 */
const SUBSIDY = {
  approximateMinProfit: TOKEN / 10n,
  max: 10_000n * TOKEN,
  minFee: TOKEN / 4n,
  minCreditedAmount: TOKEN,
  overheadGas: 0n,
};
const SUBSIDY_POT = 10_000n * TOKEN;
/** More than any one rung's subsidy. Each rung checks the pot still holds it. */
const RUNG_SUBSIDY_BOUND = 100n * TOKEN;
/** The subsidy case's condition. At 5 gwei the relayer's floor for a first sweep is about 5.5 to 7 tokens. */
const SUBSIDY_CASE_RUNG: GasRung = GAS_LADDER.find(({ name }) => name === '5 gwei')!;
/**
 * A subsidy that covers the relayer's floor at {@link SUBSIDY_CASE_RUNG}, so the 0.25 fee alone is far below the floor
 * and the fee with the subsidy is above it. The subsidy prices the metered sweep, about 210k gas for a first sweep, at
 * the base fee only. The overhead gas is priced with it and covers what the relayer's floor adds: the gas outside the
 * meter, the tip and the fee ceiling's headroom. The payout is then about 11 tokens.
 */
const SUBSIDY_COVERING_THE_FLOOR = { ...SUBSIDY, overheadGas: 600_000n };
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';

/**
 * A first sweep deploys the SIPA and sweeps it in one deposit subsidy call. A later sweep of a SIPA that already has
 * code only sweeps it.
 */
type SweepFlow = 'deploy-and-sweep' | 'sweep';
const RUNGS: { flow: SweepFlow; rung: GasRung }[] = (['deploy-and-sweep', 'sweep'] as const).flatMap(flow =>
  GAS_LADDER.map(rung => ({ flow, rung })),
);

/**
 * With a sufficient deposit subsidy (a funded pot whose cap does not bind), a profitable relayer sweeps a user's
 * deposit at every rung of the gas ladder. The sweep pays its fixed fee, and the subsidy tops the fee up to the gas it
 * prices plus its margin. The relayer runs at the production floor.
 *
 * The chain is pipelined, so the sequencer keeps producing L1 blocks through every rung.
 */
describe('e2e_deposit_relayer_economics', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);

  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let l1PublicClient: PublicClient;
  let l1: DeployedDepositL1;
  let broadcaster: BroadcasterContract;
  let recipient: AztecAddress;
  let recoveryCommitment: Fr;
  let rollupVersion: bigint;
  let token: ReturnType<typeof depositToken>;
  let relayer: RelayerHarness;
  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    l1Client = deployL1ContractsValues.l1Client;
    const readL1RpcUrl = getL1RpcUrl(rollupSetup);
    l1PublicClient = createPublicClient({ chain: foundry, transport: http(readL1RpcUrl), ccipRead: false });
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
      // One deposit for each rung and one for the subsidy case.
      mintAmount: BigInt(RUNGS.length + 1) * DEPOSIT_AMOUNT,
      subsidy: SUBSIDY,
      subsidyBudget: SUBSIDY_POT,
    });
    token = depositToken(l1Client, l1.token);
    expect(await token.read.balanceOf([l1.depositSubsidy])).toBe(SUBSIDY_POT);

    await closeGate(rollupSetup);
    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-relayer-deposit-economics-e2e-',
      relayerPrivateKey,
      deployment: relayerDeploymentAt(l1.portal, rollupSetup, {
        nameRegistry: l1.nameRegistry,
        accountMetadataRegistry: l1.accountMetadataRegistry,
        sipaFactory: l1.sipaFactory,
        broadcaster: broadcaster.address.toString(),
        depositSubsidy: l1.depositSubsidy,
        operationExecutor: l1.operationExecutor,
      }),
      // Sweeps need no TEE signature.
      teeSigner: LocalTeeSigner.random({
        l1Portal: EthAddress.fromString(l1.portal),
        l1ChainId: BigInt(l1Client.chain.id),
        l2Portal: AztecAddress.ZERO,
        rollupVersion,
      }),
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
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  // The gate defers every operation between rungs. A failed rung's sweep stays pending, and a later rung can settle it
  // too, so each rung finds its settlement by its own SIPA.
  afterEach(() => closeGate(rollupSetup));

  /** A funded SIPA and the operation that sweeps it by `flow`. A `sweep` SIPA is deployed here, not by the relayer. */
  const prepareSweep = async (flow: SweepFlow): Promise<{ sipa: Address; operation: BroadcastL1Operation }> => {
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
    };
    if (flow === 'sweep') {
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({ to: l1.sipaFactory, data: encodeDeploySIPA(deployArgs) }),
      );
      await expectContractCode(l1Client, sipa);
    }
    await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));

    const sweep = {
      sipa,
      sweepArgs: { token: l1.token, relayer: l1.operationExecutor, intentData, proofs: '0x' as Hex },
      depositSubsidy: l1.depositSubsidy,
      payoutToken: l1.token,
      condition: L1OperationCondition.immediate(),
    };
    const operation =
      flow === 'sweep'
        ? buildSipaSweepOperation(sweep)
        : buildSipaDeployAndSweepOperation({
            ...sweep,
            sipaFactory: l1.sipaFactory,
            intent: SipaIntent.Deposit,
            deployArgs,
          });
    return { sipa, operation };
  };

  /** Sweeps a new deposit by `flow` at `rung`, and expects a profitable settlement with a subsidy. */
  const sweepAtRung = async (flow: SweepFlow, rung: GasRung): Promise<LadderSettlement> => {
    const { sipa, operation } = await prepareSweep(flow);
    const operationId = computeL1OperationId(operation);
    await broadcastL1Operation(broadcaster, operation).send({ from: recipient });
    // The gate defers the sweep once the relayer stores it.
    await relayer.waitForOperation(operationId);
    expect(await token.read.balanceOf([l1.depositSubsidy])).toBeGreaterThan(RUNG_SUBSIDY_BOUND);

    const { decision, baseFeeWei } = await decideAtRung(rollupSetup, relayer, operationId, rung);
    logger.info(`${flow} at ${rung.name}: the relayer decided ${decision} at a base fee of ${baseFeeWei} wei`);
    expect(decision).toBe('executed');

    const [settlement] = await findSweepReceipts(l1Client, l1.token, sipa);
    // The executor forwards the fee and the subsidy to the relayer in the sweep tx.
    return await expectProfitableSettlement(l1Client, {
      hash: settlement.transactionHash,
      token: l1.token,
      executor: l1.operationExecutor,
      subsidy: l1.depositSubsidy,
      relayer: relayerAddress,
      rung,
    });
  };

  // A fee below the relayer's floor that the subsidy lifts over it. It settles only if the relayer counts the subsidy
  // in the payout it quotes.
  it(
    `deploy-and-sweep at ${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`,
    async () => {
      await setDepositSubsidyConfig(l1Client, l1.depositSubsidy, SUBSIDY_COVERING_THE_FLOOR);
      try {
        const settlement = await sweepAtRung('deploy-and-sweep', SUBSIDY_CASE_RUNG);
        expectSettledOnTheSubsidy(settlement, DEPOSIT_SWEEP_FEE);
      } finally {
        await setDepositSubsidyConfig(l1Client, l1.depositSubsidy, SUBSIDY);
      }
    },
    TIMEOUT,
  );

  it.each(RUNGS)(
    '$flow at $rung.name: a profitable relayer sweeps the deposit',
    async ({ flow, rung }) => {
      await sweepAtRung(flow, rung);
    },
    TIMEOUT,
  );
});
