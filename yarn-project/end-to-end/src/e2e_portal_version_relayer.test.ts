import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  DEPOSIT_SWEEP_FEE,
  DepositSubsidyAbi,
  ForwardingTableAbi,
  PortalFactoryAbi,
  deployOperationExecutor,
  deploySIPAImplementations,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type SqliteStateStore } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  buildDepositSweepOperation,
  findSweepReceipts,
  prepareSipa,
  setDepositSubsidyConfig,
} from './test_utils/deposit/deposit_l1.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice, setNextL1BaseFee } from './test_utils/l1/gas.js';
import { getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import { FEED_ANSWER } from './test_utils/l1/price_feed_stub.js';
import { expectSettlementPaysItsGas, findSettlementHashes, readSettlement } from './test_utils/l1/settlement.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import {
  WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
  depositToAlice,
  expectWithdrawalSubsidyWithinGas,
  withdrawWithBroadcast,
} from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const GWEI = 10n ** 9n;
const TOKEN = 10n ** 18n;
/** What Alice deposits through the portal and then withdraws. */
const WITHDRAWAL_AMOUNT = 1_000n * TOKEN;
const PROCESSOR_TIP = 100n * TOKEN;
const PROVER_TIP = 70n * TOKEN;
/** What a sender pays into a SIPA. */
const SIPA_DEPOSIT = TOKEN;
/** Each subsidy's pot. Its cap and its pot never bind in this suite. */
const SUBSIDY_BUDGET = 1_000n * TOKEN;
const DEPOSIT_SUBSIDY = {
  approximateMinProfit: 25n * 10n ** 16n,
  max: 100n * TOKEN,
  minFee: 25n * 10n ** 16n,
  minCreditedAmount: 0n,
  overheadGas: 0n,
};
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/** One portal of the version, and what the suite records about it. */
interface VersionPortal {
  portal: Portal;
  depositSIPAImplementation: Address;
  /** The relayer's state for this portal's deployment. */
  store: SqliteStateStore;
  depositOperation?: Hex;
  withdrawalOperation?: Hex;
}

/**
 * One version with a portal for each of two tokens, as `multi_token_enclave.md` describes: one TeeRegistry, one
 * PortalFactory and one registered TEE signer. One relayer is pinned to the first portal and finds the second as another
 * deployment on the same rollup. Both portals share one broadcaster, as the labels of one deployment env do. The relayer
 * settles a SIPA deposit and a withdrawal on each portal, and each portal's subsidies pay in its own token.
 */
describe('e2e_portal_version_relayer', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);

  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let publicClient: PublicClient;
  let rollupVersion: bigint;
  let broadcaster: BroadcasterContract;
  let executor: EthAddress;
  let relayer: RelayerHarness;
  const portals: VersionPortal[] = [];

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    const { accounts, wallet, deployL1ContractsValues } = rollupSetup.context;
    l1Client = deployL1ContractsValues.l1Client;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    publicClient = createPublicClient({ chain: foundry, transport: http(getL1RpcUrl(rollupSetup)), ccipRead: false });

    const factory = new PortalFactory(rollupSetup);
    const portalOptions = {
      subsidyPricing: { withdrawalSubsidyStartPriceWei: 0n, maxSubsidyPerWithdrawal: 100n * TOKEN },
      subsidyBudget: SUBSIDY_BUDGET,
      // Two SIPA deposits on the first portal: its sweep test, and the separation test's marker.
      mintAmount: WITHDRAWAL_AMOUNT + 2n * SIPA_DEPOSIT,
    };
    const first = await factory.deployPortal(portalOptions);
    const second = await factory.deployPortal({ ...portalOptions, version: first });

    ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
    executor = await deployOperationExecutor(l1Client);

    // A deposit SIPA reaches its portal through the forwarding table, so both portals share one implementation.
    const { depositSIPAImplementation } = await deploySIPAImplementations(l1Client, publicClient, {
      sipaFactory: rollupSetup.sipaFactory.toString() as Address,
      portal: first.portal.address.toString() as Address,
      nameRegistry: rollupSetup.nameRegistry.toString() as Address,
    });
    const forwardingTable = rollupSetup.forwardingTable.toString() as Address;
    for (const portal of [first, second]) {
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: forwardingTable,
          abi: ForwardingTableAbi,
          functionName: 'setRow',
          args: [portal.token.address, portal.portal.address.toString() as Address, DEPOSIT_SWEEP_FEE, 0n],
        }),
      );
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: portal.depositSubsidyAddress.toString() as Address,
          abi: DepositSubsidyAbi,
          functionName: 'setTableAllowed',
          args: [forwardingTable, true],
        }),
      );
      await setDepositSubsidyConfig(l1Client, portal.depositSubsidyAddress.toString() as Address, DEPOSIT_SUBSIDY);
      await waitForL1(
        l1Client,
        await portal.token.write.mint([portal.depositSubsidyAddress.toString(), SUBSIDY_BUDGET]),
      );
    }

    const deployment = (portal: Portal, label: string) =>
      relayerDeploymentFor(portal, rollupSetup, {
        label,
        broadcaster: broadcaster.address.toString(),
        operationExecutor: executor.toString(),
        depositSubsidy: portal.depositSubsidyAddress.toString(),
      });
    const signers = new Map([first, second].map(portal => [portal.portal.address.toString(), portal.signer]));
    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-relayer-portal-version-e2e-',
      relayerPrivateKey,
      deployment: deployment(first, 'v'),
      historical: [deployment(second, 'v-b')],
      // Each worker signs with the version's one key, linked to its own portal, as the fleet does per request.
      teeSignerFor: portal => signers.get(portal.toString()),
      config: {
        readL1RpcUrl: getL1RpcUrl(rollupSetup),
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        disableSubmission: false,
        // The production profit policy: the payout has to cover the relayer's own gas.
        allowUnprofitable: false,
        l1OperationsPollIntervalMs: WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
    portals.push(
      { portal: first, depositSIPAImplementation, store: relayer.store },
      { portal: second, depositSIPAImplementation, store: relayer.historicalStores[0] },
    );
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  const tokenBalance = (portal: Portal, owner: EthAddress | Address) =>
    portal.token.read.balanceOf([owner.toString() as Address]);

  it('deploys both portals through one factory, with one TeeRegistry and one registered signer', async () => {
    const [first, second] = portals.map(({ portal }) => portal);
    const deployed = await l1Client.getContractEvents({
      abi: PortalFactoryAbi,
      eventName: 'PortalDeployed',
      fromBlock: 0n,
    });
    const factoryOf = (portal: Portal) =>
      deployed.find(log => log.args.portal?.toLowerCase() === portal.portal.address.toString().toLowerCase())?.address;
    expect(factoryOf(first)).toBeDefined();
    expect(factoryOf(second)).toBe(factoryOf(first));
    expect(second.teeRegistry.address.equals(first.teeRegistry.address)).toBe(true);
    expect(second.signer.ethAddress.equals(first.signer.ethAddress)).toBe(true);
    expect(second.signer.registrationLeafIndex).toBe(first.signer.registrationLeafIndex);
    expect(second.token.address.toLowerCase()).not.toBe(first.token.address.toLowerCase());
  });

  /** Funds a SIPA of `entry`'s portal, broadcasts its sweep, and waits until that portal's worker settles it. */
  const sweepDeposit = async (entry: VersionPortal): Promise<{ operationId: Hex; sipa: Address }> => {
    // At this price the production fee and subsidy clear the floor, as in `e2e_deposit_l1_operation_relayer`.
    await setEthUsdPrice(rollupSetup, FLOOR_CLEARING_ETH_USD);
    const { portal } = entry;
    const [, recipient] = rollupSetup.context.accounts;
    const recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.fromString(l1Client.account.address));
    const l1 = {
      token: portal.token.address as Address,
      sipaFactory: rollupSetup.sipaFactory.toString() as Address,
      depositSIPAImplementation: entry.depositSIPAImplementation,
      depositSubsidy: portal.depositSubsidyAddress.toString() as Address,
      operationExecutor: executor.toString() as Address,
      forwardingTable: rollupSetup.forwardingTable.toString() as Address,
    };
    const prepared = await prepareSipa(publicClient, l1, { recipient, recoveryCommitment, rollupVersion });

    // The subsidy prices the sweep's gas at the base fee it is written for.
    await setNextL1BaseFee(rollupSetup, GWEI);
    await waitForL1(l1Client, await portal.token.write.transfer([prepared.sipa, SIPA_DEPOSIT]));
    const operation = buildDepositSweepOperation(l1, prepared, { recoveryCommitment, rollupVersion });
    await broadcastL1Operation(broadcaster, operation).send({ from: recipient });

    const operationId = computeL1OperationId(operation);
    await relayer.waitForOperation(operationId, row => row.status === 'executed', entry.store);
    return { operationId, sipa: prepared.sipa };
  };

  it.each([0, 1])(
    'sweeps a SIPA deposit into portal %i and pays the relayer the fee plus that portal deposit subsidy',
    async index => {
      const entry = portals[index];
      const { portal } = entry;
      const before = {
        relayer: await tokenBalance(portal, relayerAddress),
        portal: await tokenBalance(portal, portal.portal.address),
        subsidy: await tokenBalance(portal, portal.depositSubsidyAddress),
      };

      const { operationId, sipa } = await sweepDeposit(entry);
      entry.depositOperation = operationId;
      const [receipt] = await findSweepReceipts(l1Client, portal.token.address as Address, sipa);
      expect(receipt?.from.toLowerCase()).toBe(relayerAddress.toString().toLowerCase());

      const depositFee = DEPOSIT_SWEEP_FEE;
      const subsidyPaid = (await tokenBalance(portal, relayerAddress)) - before.relayer - depositFee;
      logger.info(`Portal ${index} sweep: fee ${depositFee}, deposit subsidy ${subsidyPaid}`);
      expect(subsidyPaid).toBeGreaterThan(0n);
      expect(subsidyPaid).toBeLessThanOrEqual(DEPOSIT_SUBSIDY.max);
      expect(before.subsidy - (await tokenBalance(portal, portal.depositSubsidyAddress))).toBe(subsidyPaid);
      expect((await tokenBalance(portal, portal.portal.address)) - before.portal).toBe(SIPA_DEPOSIT - depositFee);
    },
    TIMEOUT,
  );

  it.each([0, 1])(
    'settles a withdrawal from portal %i and pays the relayer its tip plus that portal withdrawal subsidy',
    async index => {
      const entry = portals[index];
      // The withdrawal flow runs at the stub price, as `e2e_withdrawal_subsidy` does.
      await setEthUsdPrice(rollupSetup, FEED_ANSWER);
      const { portal } = entry;
      await depositToAlice(rollupSetup, portal, WITHDRAWAL_AMOUNT);
      const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
        l1Recipient: BOB_L1_RECIPIENT,
        amount: WITHDRAWAL_AMOUNT,
        processorTip: PROCESSOR_TIP,
        proverTip: PROVER_TIP,
      });
      entry.withdrawalOperation = operationId;
      // The relayer stores the operation from the unproven L2 head, and it waits until the Outbox carries the burn.
      await relayer.waitForOperation(operationId, row => row.status === 'waiting', entry.store);
      const before = {
        recipient: await tokenBalance(portal, BOB_L1_RECIPIENT),
        relayer: await tokenBalance(portal, relayerAddress),
      };
      const startBlock = await l1Client.getBlockNumber();

      await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
      await rollupSetup.waitForReceiptProven(receipt);
      await relayer.waitForOperation(operationId, row => row.status === 'executed', entry.store);

      const settlementOf = { token: portal.token.address, executor, relayer: relayerAddress };
      const hashes = await findSettlementHashes(l1Client, { ...settlementOf, fromBlock: startBlock + 1n });
      expect(hashes).toHaveLength(1);
      const settlement = await readSettlement(l1Client, hashes[0], {
        ...settlementOf,
        subsidy: portal.withdrawalSubsidyAddress,
      });
      logger.info(`Portal ${index} withdrawal: payout ${settlement.payout}, subsidy ${settlement.subsidyPaid}`);

      expectSettlementPaysItsGas(settlement, relayerAddress, FEED_ANSWER);
      expect(settlement.subsidyPaid).toBeGreaterThan(0n);
      expect(settlement.payout).toBe(PROCESSOR_TIP + settlement.subsidyPaid);
      await expectWithdrawalSubsidyWithinGas(l1Client, portal, settlement, FEED_ANSWER);
      expect((await tokenBalance(portal, relayerAddress)) - before.relayer).toBe(
        PROCESSOR_TIP + settlement.subsidyPaid,
      );
      expect((await tokenBalance(portal, BOB_L1_RECIPIENT)) - before.recipient).toBe(
        WITHDRAWAL_AMOUNT - PROCESSOR_TIP - PROVER_TIP,
      );
    },
    TIMEOUT,
  );

  it('keeps each portal operations out of the other portal worker', async () => {
    const [first, second] = portals;
    // A worker reads L2 blocks in order, so once it settles a later operation, an absent row is its decision.
    await relayer.expectNeverStored(first.depositOperation!, second.withdrawalOperation!, second.store);
    await relayer.expectNeverStored(first.withdrawalOperation!, second.withdrawalOperation!, second.store);
    // The first portal's last operation is earlier than the second's withdrawal, so a new sweep is its marker.
    const { operationId: firstMarker } = await sweepDeposit(first);
    await relayer.expectNeverStored(second.depositOperation!, firstMarker, first.store);
    await relayer.expectNeverStored(second.withdrawalOperation!, firstMarker, first.store);
  });
});
