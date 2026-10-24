// The inter-rollup migration tests. For every source in `migration/sources.json`, they move user funds from that old
// deployment to the destination and spend them there.
//
// The source runs as a separate process from its own pinned artifact, with its own Aztec version. The test talks to it
// only through the protocol of `@oxide/migration-lib`: L1 addresses, chain data and calldata, as in production.
// Everything on this side is the destination: this checkout's rollup, portals, production relayer and wallet flows.
//
// Run it with `migration/test.sh`.
import { TestERC20Bytecode } from '@aztec-foundation/l1-artifacts/TestERC20Bytecode';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';

import {
  CANONICAL_ENTRY_POINT_V08,
  EntryPointAbi,
  SipaIntent,
  TestERC20Abi,
  deployOperationExecutor,
  getUserRecord,
  readMetadataStateHash,
} from '@oxide/l1-contracts';
import type { Result } from '@oxide/migration-lib/protocol.js';
import {
  type RequiredScenario,
  ScenarioChecklist,
  migrationPath,
  noteCount,
  requiredScenarios,
} from '@oxide/migration-lib/scenarios.js';
import { parseSourceList, selectSources } from '@oxide/migration-lib/source_list.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { buildMigrationOperation } from '@oxide/oxide-client/migration_operation.js';
import { readRecordUpdateResult } from '@oxide/oxide-client/record_update.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { buildMigrationExecutorCall } from '@oxide/oxide-lib/migration_executor.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, LogCursorSources } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  keccak256,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import {
  REPLAY_ERROR,
  readCanonicalRollup,
  readPortalOwner,
  readPortalState,
  replayErrorName,
  switchCanonicalRollup,
} from './test_utils/inter_rollup/cutover.js';
import {
  type DestinationCommitment,
  type DestinationDeposit,
  type DestinationPortal,
  Destinations,
} from './test_utils/inter_rollup/destinations.js';
import {
  type DirectMigration,
  MIGRATION_SUBSIDY_FUNDING,
  deployDirectMigration,
  migratedEvents,
  subsidyBalance,
  subsidyPayments,
} from './test_utils/inter_rollup/direct_migration.js';
import { type MigrationContext, migrationLogger, step } from './test_utils/inter_rollup/migration_step.js';
import { SourceProcess } from './test_utils/inter_rollup/source_process.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice } from './test_utils/l1/gas.js';
import { deploy, getL1PrivateKey, getL1RpcUrl } from './test_utils/l1/l1.js';
import {
  MetadataMigrationHarness,
  type NameMigration,
  type NameRecord,
  nameNotificationContentHash,
} from './test_utils/migration/metadata_migration.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 40 * 60_000;
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE_LIST = parseSourceList(JSON.parse(readFileSync(join(REPO_ROOT, 'migration/sources.json'), 'utf8')));
const SOURCES = selectSources(SOURCE_LIST, process.env.OXIDE_MIGRATION_SOURCES);
const RUN_DIR = process.env.OXIDE_MIGRATION_LOG_DIR ?? join(tmpdir(), `oxide-migration-${Date.now()}`);
const ARTIFACT_BASE_URL = process.env.OXIDE_MIGRATION_ARTIFACT_BASE_URL ?? SOURCE_LIST.artifactBaseUrl;
const CACHE_DIR = process.env.OXIDE_MIGRATION_CACHE_DIR ?? join(homedir(), '.cache', 'oxide-migration');
const RELAYER_KEY_ENV_VAR = 'OXIDE_E2E_MIGRATION_RELAYER_KEY';
const RECORD_RELAYER_KEY_ENV_VAR = 'OXIDE_E2E_MIGRATION_RECORD_RELAYER_KEY';
/**
 * The most gas that the migration subsidy can price below the gas of the relayer's transaction. It is the tolerance of
 * the forge calibration of the subsidy (`PRICED_MIGRATION_TOLERANCE` in `MigrationRelay.sol`), so that the subsidy does
 * not pay the relayer much less than the transaction costs.
 */
const MAX_PRICED_GAS_UNDER_RECEIPT = 2_000n;
/**
 * The most gas that the migration subsidy can price above the gas of the relayer's transaction. The subsidy adds
 * fixed estimates of the gas outside its frame, so it can pay a little more than the receipt shows. The observed
 * maximum is about 3,700 gas, on a frozen-deposit refund.
 */
const MAX_PRICED_GAS_OVER_RECEIPT = 5_000n;

if (SOURCES.length === 0) {
  throw new Error('The source list names no source, so the migration tests would test nothing');
}

/** The seed request of one scenario. A withdrawal scenario initiates a withdrawal to `recipient`. */
function seedParams(s: RequiredScenario, recipient: () => Address) {
  const base = { id: s.id, portal: s.portal, amount: String(s.amount) };
  switch (s.recovery) {
    case 'frozen-notes':
      return { ...base, recovery: s.recovery, notes: noteCount(s) };
    case 'frozen-deposit':
    case 'unprocessed-deposit':
      return { ...base, recovery: s.recovery };
    case 'withdrawal':
      return { ...base, recovery: s.recovery, recipient: recipient().toLowerCase(), relayerTip: String(s.relayerTip) };
  }
}

describe.each(SOURCES)('migration from $id', source => {
  const required = requiredScenarios(source);
  const checklist = new ScenarioChecklist(required);
  const context: MigrationContext = { source: source.id, logDir: join(RUN_DIR, source.id) };
  /**
   * The L1 account that each withdrawal scenario's user withdraws to. The test holds the key, as the user's wallet
   * does.
   */
  const withdrawalRecipients = new Map<string, PrivateKeyAccount>(
    required.filter(s => s.recovery === 'withdrawal').map(s => [s.id, privateKeyToAccount(generatePrivateKey())]),
  );
  /** The recovery operations that ran, with their scenario and the source portal they called, for the end-state checks. */
  const executed: { scenario: RequiredScenario; operation: BroadcastL1Operation; portal: Address }[] = [];
  /** The source portals that a direct scenario migrates from. */
  const directPortals = [...new Set(required.filter(s => migrationPath(s) === 'direct').map(s => s.portal))];
  /** The destination's migration executor and subsidy for each source portal in `directPortals`, by portal label. */
  const directMigrations = new Map<string, DirectMigration>();

  let dest: RollupSetup;
  let publicClient: PublicClient;
  let sourceProcess: SourceProcess | undefined;
  let sourcePortals: Map<string, { portal: Address; underlying: Address; plainWithdrawalExecutor?: Address }>;
  let detectedBeforeFinalization: Result<'detectWithdrawals'>['withdrawals'];
  let destinations: Destinations;
  /** The source user of each scenario, as the source derived it. */
  let sourceOwners: Map<string, string>;
  let sourceRollupVersion: bigint;
  let sharedRegistry: Address;
  /** The name layout on the destination, for the scenarios that rewrite a name record. Made on first use. */
  let names: MetadataMigrationHarness | undefined;
  let operationExecutor: Address;
  let relayer: RelayerHarness | undefined;
  /**
   * The payout token of the record updates. Only the relayer of a record update accepts it, so the production relayer
   * of the suite never stores a record update.
   */
  let recordPayoutToken: Address | undefined;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // The runner starts without the destination, so a bad source fails before the destination starts.
    sourceProcess = await step(context, 'start the source runner', () =>
      SourceProcess.open(source, required, {
        artifactBaseUrl: ARTIFACT_BASE_URL,
        cacheDir: CACHE_DIR,
        logDir: context.logDir,
        repoRoot: REPO_ROOT,
      }),
    );
    const runner = sourceProcess;
    // A scenario that names more notes than one proof holds must still need more than one proof for this source.
    expect(Math.max(...required.map(noteCount))).toBeGreaterThan(runner.hello.maxNotesPerRefund);

    dest = await step(context, 'start the destination rollup', () =>
      RollupSetup.create({
        accounts: { amount: 1 + 2 * required.length },
        // Automine does not prove. While the source rollup works on the shared L1, a narrow proof window would let
        // L1 time prune the destination's unproven blocks.
        setupOptions: { aztecProofSubmissionEpochs: 16 },
      }),
    );
    publicClient = createPublicClient({ transport: http(getL1RpcUrl(dest)) });
    const { l1Client } = dest.context.deployL1ContractsValues;

    const deployment = await step(context, 'start the source deployment on the shared L1', () =>
      runner.call('start', {
        l1RpcUrl: getL1RpcUrl(dest),
        l1ChainId: String(l1Client.chain.id),
        portals: source.portals.map(label => ({ label })),
      }),
    );
    expect(deployment.portals.map(p => p.label)).toEqual(source.portals);
    sourcePortals = new Map(
      deployment.portals.map(p => [
        p.label,
        {
          portal: getAddress(p.portal),
          underlying: getAddress(p.underlying),
          plainWithdrawalExecutor: p.plainWithdrawalExecutor ? getAddress(p.plainWithdrawalExecutor) : undefined,
        },
      ]),
    );
    const registry = getAddress(deployment.registry);
    sharedRegistry = registry;
    sourceRollupVersion = BigInt(deployment.rollupVersion);

    await step(context, 'seed the source funds', async () => {
      const seeded = await runner.call('seed', {
        scenarios: required.map(s => seedParams(s, () => withdrawalRecipients.get(s.id)!.address)),
      });
      sourceOwners = new Map(seeded.scenarios.map(s => [s.id, s.owner]));
    });

    await step(context, 'refuse a non-owner freeze while the source rollup is canonical', async () => {
      await expect(runner.call('freeze', { portal: source.portals[0] })).rejects.toThrow(/RollupStillCanonical/);
    });

    await step(context, 'make the destination rollup canonical in the shared Registry', async () => {
      expect(getAddress(await readCanonicalRollup(publicClient, registry))).toBe(getAddress(deployment.rollup));
      await switchCanonicalRollup(dest, publicClient, registry);
      expect(getAddress(await readCanonicalRollup(publicClient, registry))).toBe(getAddress(dest.rollup.address));
      // The test reads each source portal's binding on L1 itself.
      for (const { portal, underlying } of sourcePortals.values()) {
        const state = await readPortalState(publicClient, portal);
        expect(getAddress(state.registry)).toBe(registry);
        expect(getAddress(state.rollup)).toBe(getAddress(deployment.rollup));
        expect(getAddress(state.underlying)).toBe(underlying);
      }
    });

    destinations = await step(context, 'deploy the destination portals on the shared Registry', async () => {
      const deployed = await Destinations.deploy(dest, publicClient, {
        underlyings: [...sourcePortals.values()].map(p => p.underlying),
        registry,
      });
      for (const { portal } of deployed.deployment.portals) {
        expect((await portal.portal.getRegistry()).toChecksumString()).toBe(registry);
        expect((await portal.portal.getRollup()).toChecksumString()).toBe(getAddress(dest.rollup.address));
      }
      return deployed;
    });

    operationExecutor = await step(
      context,
      "deploy the destination relayer's OperationExecutor",
      async () => (await deployOperationExecutor(l1Client)).toString() as Address,
    );

    // The destination deploys each migration executor before the freeze, so a user can migrate from the freeze on.
    // Every subsidy pays in the first portal's underlying, as in production the sUSDS subsidy pays in DAI.
    const subsidyToken = sourcePortals.get(source.portals[0])!.underlying;
    for (const label of directPortals) {
      await step(context, `deploy the MigrationExecutor of source portal ${label} and fund its subsidy`, async () => {
        const { portal, underlying } = sourcePortals.get(label)!;
        const destination = destinations.forUnderlying(underlying);
        const migration = await deployDirectMigration(dest, publicClient, {
          sourcePortal: portal,
          destinationPortal: destination.portal.portal.address.toString() as Address,
          payoutToken: subsidyToken,
          operationExecutor,
        });
        expect(await subsidyBalance(publicClient, migration)).toBe(MIGRATION_SUBSIDY_FUNDING);
        directMigrations.set(label, migration);
      });
    }

    for (const [label, { portal }] of sourcePortals) {
      await step(context, `freeze source portal ${label} as a non-owner`, async () => {
        const { txHash } = await runner.call('freeze', { portal: label });
        const receipt = await publicClient.getTransactionReceipt({ hash: txHash as Hex });
        const state = await readPortalState(publicClient, portal);
        expect(receipt.status).toBe('success');
        expect(getAddress(receipt.to!)).toBe(portal);
        const owner = await readPortalOwner(publicClient, portal);
        if (owner) {
          expect(getAddress(receipt.from)).not.toBe(getAddress(owner));
        }
        expect(state.frozen).toBe(true);
      });
    }

    await step(context, 'read the frozen source chain from the live source node', async () => {
      // Prod keeps the source node running after the cutover, so the source reads the frozen chain from it.
      const captured = await runner.call('capture', { readFrom: 'live-node' });
      // The frozen chain that every recovery reads must hold the archive that each portal stored on L1 at the freeze.
      for (const { portal } of sourcePortals.values()) {
        const state = await readPortalState(publicClient, portal);
        expect(captured.frozenChain.archiveRoot).toBe(state.freezeArchive);
        expect(BigInt(captured.frozenChain.checkpointNumber)).toBe(state.freezeCheckpointNumber);
      }
      const noteScenarios = required.filter(s => s.recovery === 'frozen-notes');
      expect(captured.discovered.map(d => d.id).sort()).toEqual(noteScenarios.map(s => s.id).sort());
      for (const scenario of noteScenarios) {
        const found = captured.discovered.find(d => d.id === scenario.id)!;
        expect(found.noteCount).toBe(noteCount(scenario));
        expect(BigInt(found.amount)).toBe(scenario.amount);
      }
    });

    await step(context, 'detect every in-flight withdrawal in the frozen chain', async () => {
      ({ withdrawals: detectedBeforeFinalization } = await runner.call('detectWithdrawals', {}));
      expect(detectedBeforeFinalization.map(withdrawalKey).sort()).toEqual(
        required
          .filter(s => s.recovery === 'withdrawal')
          .map(expectedWithdrawalKey)
          .sort(),
      );
      expect(detectedBeforeFinalization.every(w => !w.settled)).toBe(true);
    });

    await step(context, "start the destination's production relayer", async () => {
      // The source runner reinstalled the shared ETH/USD feed. At this price every production payout clears the floor.
      await setEthUsdPrice(dest, FLOOR_CLEARING_ETH_USD);
      // One worker for each destination portal. The portals are entries of one label and share one broadcaster.
      const { broadcaster, portals } = destinations.deployment;
      const [pinned, ...others] = portals.map(d =>
        relayerDeploymentFor(d.portal, dest, {
          label: 'destination',
          broadcaster: broadcaster.address.toString(),
          operationExecutor,
          depositSubsidy: d.depositSubsidy,
        }),
      );
      relayer = await RelayerHarness.start({
        rollupSetup: dest,
        tempDirPrefix: `oxide-migration-${source.id}-`,
        relayerPrivateKey: getL1PrivateKey(9),
        // Each worker signs with the version's one key, linked to its own portal.
        teeSignerFor: portal => portals.find(d => d.portal.portal.address.equals(portal))?.portal.signer,
        deployment: pinned,
        historical: others,
        config: {
          ...relayerConfig(),
          signer: { backend: 'env', privateKeyEnvVar: RELAYER_KEY_ENV_VAR },
          // The production profit policy.
          allowUnprofitable: false,
        },
      });
    });
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await relayer?.stop();
    } finally {
      try {
        // A runner that does not exit cleanly fails the run.
        await sourceProcess?.close();
      } finally {
        await dest?.teardown();
      }
    }
  }, TIMEOUT);

  function relayerConfig() {
    return {
      readL1RpcUrl: getL1RpcUrl(dest),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      modes: ['l1-operations' as const],
      disableSubmission: false,
      l1OperationsPollIntervalMs: 1_000,
      l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
    };
  }

  /**
   * Starts a second production relayer for a record update, which pays nothing. It runs with the profit floor off, as
   * the mainnet relayer does. The relayer of the suite keeps the floor on, so the migration rows still show that their
   * subsidy or tip clears it. Only the second relayer accepts the record payout token. It also accepts the token of
   * its deployment, because a relayer runs no worker for a deployment whose token it does not accept.
   */
  async function startRecordRelayer(): Promise<RelayerHarness> {
    const { l1Client } = dest.context.deployL1ContractsValues;
    recordPayoutToken ??= await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
      'Record payout',
      'RECORD',
      l1Client.account.address,
    ]);
    // A relayer starts at the proven tip. Proving every earlier block keeps the earlier broadcasts from this relayer.
    await dest.advanceAndProveEpoch();
    const key = generatePrivateKey();
    await dest.context.cheatCodes.eth.setBalance(EthAddress.fromString(privateKeyToAccount(key).address), 10n ** 18n);
    const [{ portal, depositSubsidy }] = destinations.deployment.portals;
    return RelayerHarness.start({
      rollupSetup: dest,
      tempDirPrefix: `oxide-migration-record-${source.id}-`,
      relayerPrivateKey: key,
      teeSigner: portal.signer,
      deployment: relayerDeploymentFor(portal, dest, {
        label: 'destination',
        broadcaster: destinations.deployment.broadcaster.address.toString(),
        operationExecutor,
        depositSubsidy,
      }),
      config: {
        ...relayerConfig(),
        signer: { backend: 'env', privateKeyEnvVar: RECORD_RELAYER_KEY_ENV_VAR },
        allowUnprofitable: true,
        l1OperationsPayoutTokens: [
          EthAddress.fromString(portal.token.address),
          EthAddress.fromString(recordPayoutToken),
        ],
      },
    });
  }

  function withdrawalKey(w: { portal: string; recipient: string; amount: string; relayerTip: string }): string {
    return `${w.portal}:${getAddress(w.recipient)}:${w.amount}:${w.relayerTip}`;
  }

  function expectedWithdrawalKey(s: RequiredScenario): string {
    const recipient = withdrawalRecipients.get(s.id)!.address;
    return withdrawalKey({ portal: s.portal, recipient, amount: String(s.amount), relayerTip: String(s.relayerTip) });
  }

  /** The store of every destination relayer worker, so a wait finds an operation whichever destination broadcast it. */
  function storeOf(destination: DestinationPortal) {
    const index = destinations.deployment.portals.indexOf(destination);
    return index === 0 ? relayer!.store : relayer!.historicalStores[index - 1];
  }

  /**
   * Builds the scenario's recovery with the source's code, and checks what it encoded against what the test asked. The
   * recovery is one L1 operation for each proof.
   */
  async function buildRecovery(
    scenario: RequiredScenario,
    recipient: Address,
    scenarioContext: MigrationContext,
  ): Promise<BroadcastL1Operation[]> {
    const sourcePortal = sourcePortals.get(scenario.portal)!;
    const built = await step(scenarioContext, 'build the recovery with the source code', () =>
      sourceProcess!.call('buildRecovery', {
        id: scenario.id,
        recipient: recipient.toLowerCase(),
        relayerTip: String(scenario.relayerTip),
        tipRecipient: operationExecutor.toLowerCase(),
      }),
    );
    if (built.recipient === undefined || built.relayerTip === undefined) {
      throw new Error('The runner did not report the recipient and the tip of a recovery through the plain executor');
    }
    // Both sides must agree on what the source encoded: the destination SIPA, the amount and the tip.
    expect(built.recovery).toBe(scenario.recovery);
    expect(getAddress(built.recipient)).toBe(getAddress(recipient));
    expect(BigInt(built.amount)).toBe(scenario.amount);
    expect(BigInt(built.relayerTip)).toBe(scenario.relayerTip);
    expect(getAddress(built.tipRecipient)).toBe(getAddress(operationExecutor));
    // From protocol 2, the runner also reports the executor that the proofs commit to: the plain withdrawal executor.
    if ('executor' in built && sourcePortal.plainWithdrawalExecutor) {
      expect(getAddress(built.executor)).toBe(sourcePortal.plainWithdrawalExecutor);
    }
    // One operation for each proof: the source splits notes that one proof cannot hold.
    const proofs =
      scenario.recovery === 'frozen-notes'
        ? Math.ceil(noteCount(scenario) / sourceProcess!.hello.maxNotesPerRefund)
        : 1;
    expect(built.operations).toHaveLength(proofs);
    return built.operations.map(operation => {
      expect(getAddress(operation.target)).toBe(sourcePortal.portal);
      expect(getAddress(operation.payoutToken)).toBe(sourcePortal.underlying);
      return {
        target: EthAddress.fromString(operation.target),
        payoutToken: EthAddress.fromString(operation.payoutToken),
        calldata: Buffer.from(operation.calldata.slice(2), 'hex'),
        condition: L1OperationCondition.immediate(),
      };
    });
  }

  /**
   * Builds the scenario's direct migration with the source's code: a refund that names the destination's
   * `MigrationExecutor`, with a user payload that deposits under `commitment`. It checks what the proofs commit to, and
   * returns one L1 operation for each proof. Each operation goes through the migration subsidy, which forwards the
   * calldata to the source portal unchanged and pays the relayer.
   */
  async function buildDirectRecovery(
    scenario: RequiredScenario,
    commitment: DestinationCommitment,
    migration: DirectMigration,
    scenarioContext: MigrationContext,
  ): Promise<BroadcastL1Operation[]> {
    const sourcePortal = sourcePortals.get(scenario.portal)!;
    const call = buildMigrationExecutorCall({
      executor: EthAddress.fromString(migration.executor),
      recipientCommitment: commitment.recipientCommitment,
      relayerTip: scenario.relayerTip,
    });
    const userPayload = `0x${call.userPayload.toString('hex')}`;
    const built = await step(scenarioContext, 'build the direct migration with the source code', () =>
      sourceProcess!.call('buildRecovery', {
        id: scenario.id,
        tipRecipient: operationExecutor.toLowerCase(),
        executorCall: { executor: migration.executor.toLowerCase(), userPayload },
      }),
    );
    expect(built.recovery).toBe(scenario.recovery);
    expect(BigInt(built.amount)).toBe(scenario.amount);
    expect(getAddress(built.tipRecipient)).toBe(getAddress(operationExecutor));
    if (!('executor' in built)) {
      throw new Error('The runner did not report the executor that its proofs commit to');
    }
    // The proofs commit to the destination's executor and to the payload that deposits under the user's commitment.
    expect(getAddress(built.executor)).toBe(migration.executor);
    expect(built.userPayload).toBe(userPayload);
    expect(built.recipient).toBeUndefined();
    // A direct scenario fits in one proof, so it makes one deposit into the destination portal.
    expect(built.operations).toHaveLength(1);
    return built.operations.map(operation => {
      expect(getAddress(operation.target)).toBe(sourcePortal.portal);
      expect(getAddress(operation.payoutToken)).toBe(sourcePortal.underlying);
      return buildMigrationOperation({
        subsidy: EthAddress.fromString(migration.subsidy),
        payoutToken: EthAddress.fromString(migration.payoutToken),
        calldata: operation.calldata as Hex,
      });
    });
  }

  /**
   * Runs one direct scenario: the source builds a refund to the destination's `MigrationExecutor`, the destination
   * relayer runs it through the migration subsidy, and the user claims the whole amount on the destination. There is
   * no SIPA, so no sweep fee; the scenario sends a tip of 0 and the subsidy pays the relayer. The subsidy can pay in
   * another token than the migrated asset, as the sUSDS subsidy pays in DAI. The relayer worker of the payout token runs
   * the operation.
   */
  async function runDirectScenario(
    scenario: RequiredScenario & { index: number },
    destination: DestinationPortal,
    users: [AztecAddress, AztecAddress],
    scenarioContext: MigrationContext,
  ) {
    if (scenario.record === 'user-op') {
      // The record update goes first: on mainnet its name notification opens the sponsored rail for the refunds.
      await runRecordUpdate(scenario, destination, users[0], scenarioContext);
    }
    const migration = directMigrations.get(scenario.portal)!;
    const sourcePortal = sourcePortals.get(scenario.portal)!.portal;
    const destinationPortal = destination.portal.portal.address.toString() as Address;
    const commitment = await step(scenarioContext, 'derive the destination recipient commitment', () =>
      destinations.prepareCommitment(destination, users[0]),
    );
    const operations = await buildDirectRecovery(scenario, commitment, migration, scenarioContext);
    const migrated = scenario.amount - scenario.relayerTip;
    await step(
      scenarioContext,
      'the destination relayer runs the migration on the frozen source portal through the subsidy',
      async () => {
        const fromBlock = await publicClient.getBlockNumber();
        const potBefore = await subsidyBalance(publicClient, migration);
        const portalReceivedBefore = await destinations.receivedBy(destination.underlying, destinationPortal);
        await relay(destinations.forUnderlying(migration.payoutToken), users[0], operations);
        // The end-state test replays each operation on the source portal.
        executed.push(...operations.map(operation => ({ scenario, operation, portal: sourcePortal })));
        // The executor deposited the amount less the tip into the destination portal of the asset, in the same
        // transaction.
        expect(await migratedEvents(publicClient, migration, commitment.recipientCommitment)).toEqual([
          { migrated, relayerTip: scenario.relayerTip, tipRecipient: getAddress(operationExecutor) },
        ]);
        expect((await destinations.receivedBy(destination.underlying, destinationPortal)) - portalReceivedBefore).toBe(
          migrated,
        );
        // The subsidy paid the relayer's OperationExecutor for each transaction, in its payout token, from its own balance.
        const payments = await subsidyPayments(publicClient, migration, {
          operationExecutor,
          priceFeed: dest.priceFeed.toString() as Address,
          fromBlock,
        });
        expect(payments).toHaveLength(operations.length);
        for (const payment of payments) {
          // The subsidy priced the gas of the receipt, at most a small tolerance below it and not much more. With the
          // forge harness gas of the same flow, these numbers give the harness-to-chain offset of the gas ceilings in
          // `MigrationSubsidy.relayedExit.t.sol`.
          migrationLogger.info(
            `migration-gas-offset source=${source.id} scenario=${scenario.id} flow=${scenario.recovery} ` +
              `notes=${scenario.recovery === 'frozen-notes' ? noteCount(scenario) : 0} gasUsed=${payment.gasUsed} ` +
              `priced=${payment.pricedGas} delta=${payment.pricedGas - payment.gasUsed} ` +
              `newInboxBucket=${payment.openedInboxBucket} relayerHeldToken=${payment.relayerHeldToken} ` +
              `tx=${payment.txHash}`,
          );
          expect(payment.pricedGas + MAX_PRICED_GAS_UNDER_RECEIPT).toBeGreaterThanOrEqual(payment.gasUsed);
          expect(payment.pricedGas - payment.gasUsed).toBeLessThanOrEqual(MAX_PRICED_GAS_OVER_RECEIPT);
        }
        const paid = payments.reduce((sum, payment) => sum + payment.amount, 0n);
        expect(potBefore - (await subsidyBalance(publicClient, migration))).toBe(paid);
      },
    );
    await claimAndSpend(scenarioContext, commitment, migrated, users);
  }

  /**
   * The user rewrites the name record with one zero-fee user operation that the account's passkey signs, before the
   * funds move. A relayer with the profit floor off runs it, and it pays the relayer nothing.
   */
  async function runRecordUpdate(
    scenario: RequiredScenario & { index: number },
    destination: DestinationPortal,
    user: AztecAddress,
    scenarioContext: MigrationContext,
  ) {
    names ??= await MetadataMigrationHarness.forDestination(dest, sharedRegistry);
    const harness = names;
    const sourceUser = AztecAddress.fromStringUnsafe(sourceOwners.get(scenario.id)!);
    const record = await step(scenarioContext, 'register the name of the user, with a passkey', () =>
      harness.prepareNameRecord({
        schema: 'current',
        accountIndex: scenario.index,
        // The user's name record points at the source deployment before the migration.
        source: {
          recipient: sourceUser,
          rollupVersion: sourceRollupVersion,
          operatorL2Address: sourceUser,
          portal: sourcePortals.get(scenario.portal)!.portal,
        },
        token: destination.underlying,
        destination: destination.portal,
        recipient: user,
        implementations: destination.implementations,
        executor: EthAddress.fromString(operationExecutor),
        passkey: true,
      }),
    );
    await step(scenarioContext, 'a relayer with the profit floor off runs the record update', async () => {
      const recordRelayer = await startRecordRelayer();
      try {
        const fromBlock = await publicClient.getBlockNumber();
        const { update, operationId, receipt } = await harness.sendRecordUpdate(record, {
          payoutToken: recordPayoutToken,
          broadcaster: destinations.deployment.broadcaster,
        });
        expect(await recordRelayer.waitForDecision(operationId)).toBe('executed');
        const result = await readRecordUpdateResult(publicClient, update, { fromBlock });
        if (result.status !== 'succeeded') {
          throw new Error(`The record update reported ${result.status}`);
        }
        expect(result.recordHeld).toBe(true);
        await harness.logRecordUpdateGas(result.txHash, update, `${source.id}-${scenario.id}`);
        // The relayer got no payout, and the account paid nothing.
        const [execution] = await publicClient.getContractEvents({
          address: CANONICAL_ENTRY_POINT_V08,
          abi: EntryPointAbi,
          eventName: 'UserOperationEvent',
          args: { userOpHash: update.userOpHash },
          fromBlock,
        });
        expect(execution.args.actualGasCost).toBe(0n);
        const tx = await publicClient.getTransaction({ hash: result.txHash });
        expect(getAddress(tx.to!)).toBe(getAddress(operationExecutor));
        const payout = await publicClient.readContract({
          address: recordPayoutToken!,
          abi: TestERC20Abi,
          functionName: 'balanceOf',
          args: [tx.from],
        });
        expect(payout).toBe(0n);
        recordRelayer.assertHealthy();
        // The relayer of the suite does not accept the record payout token. Once each of its workers has scanned the
        // block of the broadcast, which needs the block to be proven, none of them stored the operation.
        await dest.waitForReceiptProven(receipt);
        const cursorKey = {
          source: LogCursorSources.l1OperationBroadcaster,
          address: destinations.deployment.broadcaster.address,
        };
        for (const store of [relayer!.store, ...relayer!.historicalStores]) {
          await retryUntil(
            async () => ((await store.getL2Cursor(cursorKey))?.blockNumber ?? 0n) >= BigInt(receipt.blockNumber!),
            'the relayer of the suite scanning the record update',
            120,
            1,
          );
          expect(await store.getPendingL1Operation(operationId)).toBeUndefined();
        }
      } finally {
        await recordRelayer.stop();
      }
    });
    await step(scenarioContext, 'check that the user rewrote the name record on the destination', () =>
      checkNameRecord(record, user),
    );
  }

  /** Broadcasts `operations` on the destination's Broadcaster from `from`, and waits for the relayer to run each one. */
  async function relay(destination: DestinationPortal, from: AztecAddress, operations: BroadcastL1Operation[]) {
    await new BatchCall(
      dest.context.wallet,
      operations.map(operation => broadcastL1Operation(destinations.deployment.broadcaster, operation)),
    ).send({ from });
    for (const operation of operations) {
      // A blocked or dropped operation fails at once, with the relayer's reason.
      expect(await relayer!.waitForDecision(computeL1OperationId(operation), { store: storeOf(destination) })).toBe(
        'executed',
      );
    }
  }

  /**
   * Finds the destination deposit of `deposit` with its exact `credited` amount, claims it, and spends a settled note.
   */
  async function claimAndSpend(
    scenarioContext: MigrationContext,
    deposit: DestinationCommitment,
    credited: bigint,
    [user, counterparty]: [AztecAddress, AztecAddress],
  ) {
    const { destination } = deposit;
    const destDeposit = await step(
      scenarioContext,
      'find the destination deposit with its exact credited amount',
      async () => {
        const found = await destinations.findDeposit(deposit);
        expect(found.amount).toBe(credited);
        return found;
      },
    );
    await step(scenarioContext, 'claim the deposit on the destination and spend a settled note', async () => {
      const { portal } = destination;
      await dest.makeInboxMessageConsumable(destDeposit.key);
      await portal.storeDeposit(user, credited, deposit.sharedSecretSalt, destDeposit.index);
      const sent = credited / 2n;
      const returned = sent / 2n;
      // The first transfer spends the claimed deposit. The second spends the counterparty's settled note from it.
      await portal.transfer(user, counterparty, sent);
      await portal.transfer(counterparty, user, returned);
      expect(await portal.getPrivateBalance(user)).toBe(credited - sent + returned);
      expect(await portal.getPrivateBalance(counterparty)).toBe(sent - returned);
    });
  }

  /**
   * The destination SIPA that a scenario's recovery pays, with the fee that its sweep keeps. A deposit SIPA sweeps into
   * the destination portal. An update-metadata SIPA also rewrites the user's name record, as every named user does at
   * the cutover.
   */
  async function prepareDestSipa(
    scenario: RequiredScenario & { index: number },
    destination: DestinationPortal,
    user: AztecAddress,
  ): Promise<{ deposit: DestinationDeposit; sweepFee: bigint; migration?: NameMigration }> {
    if (scenario.sipa !== 'update-metadata') {
      const deposit = await destinations.prepareDeposit(destination, user, { operationExecutor });
      return { deposit, sweepFee: await destinations.sweepFee(SipaIntent.Deposit, destination) };
    }
    names ??= await MetadataMigrationHarness.forDestination(dest, sharedRegistry);
    const sourceUser = AztecAddress.fromStringUnsafe(sourceOwners.get(scenario.id)!);
    const migration = await names.prepareNameMigration({
      schema: 'current',
      accountIndex: scenario.index,
      // The user's name record points at the source deployment before the migration.
      source: {
        recipient: sourceUser,
        rollupVersion: sourceRollupVersion,
        operatorL2Address: sourceUser,
        portal: sourcePortals.get(scenario.portal)!.portal,
      },
      token: destination.underlying,
      destination: destination.portal,
      recipient: user,
      implementations: destination.implementations,
      executor: EthAddress.fromString(operationExecutor),
    });
    const { sharedSecretSalt, recipientCommitment, sipa, metadataOperation } = migration;
    const deposit = {
      destination,
      recipient: user,
      sharedSecretSalt,
      recipientCommitment,
      sipa,
      sweep: metadataOperation,
    };
    return { deposit, sweepFee: await destinations.sweepFee(SipaIntent.UpdateMetadata, destination), migration };
  }

  /**
   * Checks that the user's name record on the destination is the new record, and consumes the NamePortal message on
   * L2.
   */
  async function checkNameRecord(migration: NameRecord, user: AztecAddress) {
    const { bootstrap, owner, nameHash, namePortal, controller, destinationRegistry, record, metadata } = migration;
    expect(await getUserRecord(publicClient, destinationRegistry, owner)).toEqual(record);
    expect(await readMetadataStateHash(publicClient, controller, owner)).toBe(keccak256(metadata));
    const notifications = await names!.nameNotifications(migration);
    expect(notifications).toHaveLength(1);
    const [{ args }] = notifications;
    expect(args.nameHash).toBe(nameHash);
    expect(args.l2Recipient).toBe(names!.notification.address.toString());
    expect(args.rollupVersion).toBe(BigInt(dest.context.deployL1ContractsValues.rollupVersion));
    await dest.makeInboxMessageConsumable(Fr.fromString(args.key!));
    const contentHash = nameNotificationContentHash(bootstrap.address, nameHash);
    await names!.notification.methods
      .consume(contentHash, EthAddress.fromString(namePortal), args.index!)
      .send({ from: user });
  }

  it.each(required.map((scenario, index) => ({ ...scenario, index })))(
    '$id: recovers on L1 through the destination relayer, then claims and spends the funds on the destination',
    async scenario => {
      const scenarioContext = { ...context, scenario: scenario.id };
      const { accounts } = dest.context;
      const users: [AztecAddress, AztecAddress] = [accounts[1 + 2 * scenario.index], accounts[2 + 2 * scenario.index]];
      const destination = destinations.forUnderlying(sourcePortals.get(scenario.portal)!.underlying);
      if (migrationPath(scenario) === 'direct') {
        await runDirectScenario(scenario, destination, users, scenarioContext);
        checklist.complete(scenario.id);
        return;
      }
      const { deposit, sweepFee, migration } = await step(scenarioContext, 'derive the destination SIPA', () =>
        prepareDestSipa(scenario, destination, users[0]),
      );
      // A withdrawal pays the L1 recipient that the initiation committed to: the user's own account. A refund pays the
      // destination SIPA.
      const userL1 = scenario.recovery === 'withdrawal' ? withdrawalRecipients.get(scenario.id)! : undefined;
      const recipient = userL1 ? getAddress(userL1.address) : deposit.sipa;
      const operations = await buildRecovery(scenario, recipient, scenarioContext);
      // Each proof pays the tip once, to the destination executor.
      const tips = BigInt(operations.length) * scenario.relayerTip;
      const recovered = scenario.amount - tips;
      await step(scenarioContext, 'the destination relayer runs the recovery on the frozen source portal', async () => {
        const tipsBefore = await destinations.receivedBy(destination.underlying, operationExecutor);
        // For a withdrawal this is a third party: no source relayer, no original broadcast, and not the user.
        await relay(destination, userL1 ? accounts[0] : users[0], operations);
        executed.push(
          ...operations.map(operation => ({ scenario, operation, portal: sourcePortals.get(scenario.portal)!.portal })),
        );
        expect(await destinations.receivedBy(destination.underlying, recipient)).toBe(recovered);
        expect((await destinations.receivedBy(destination.underlying, operationExecutor)) - tipsBefore).toBe(tips);
      });
      if (userL1) {
        await step(scenarioContext, 'the user moves the withdrawn funds on to the destination SIPA', async () => {
          await dest.context.cheatCodes.eth.setBalance(EthAddress.fromString(userL1.address), 10n ** 18n);
          const wallet = createWalletClient({
            account: userL1,
            chain: dest.context.deployL1ContractsValues.l1Client.chain,
            transport: http(getL1RpcUrl(dest)),
          });
          const hash = await wallet.writeContract({
            address: destination.underlying,
            abi: TestERC20Abi,
            functionName: 'transfer',
            args: [deposit.sipa, recovered],
          });
          expect((await publicClient.waitForTransactionReceipt({ hash })).status).toBe('success');
        });
      }
      await step(scenarioContext, 'the destination relayer sweeps the SIPA into the destination portal', () =>
        relay(destination, users[0], [deposit.sweep]),
      );
      await claimAndSpend(scenarioContext, deposit, recovered - sweepFee, users);
      if (migration) {
        await step(scenarioContext, "check that the NamePortal rewrote the user's name record on the destination", () =>
          checkNameRecord(migration, users[0]),
        );
      }
      checklist.complete(scenario.id);
    },
    TIMEOUT,
  );

  it('ran every required scenario', () => {
    checklist.assertComplete();
  });

  it('left nothing in the source portals and nothing for a third party to finalize, and no recovery runs twice', async () => {
    await step(context, 'check the source end state on L1', async () => {
      for (const [label, { portal, underlying }] of sourcePortals) {
        const balance = await publicClient.readContract({
          address: underlying,
          abi: TestERC20Abi,
          functionName: 'balanceOf',
          args: [portal],
        });
        expect({ label, balance }).toEqual({ label, balance: 0n });
      }
      const { withdrawals } = await sourceProcess!.call('detectWithdrawals', {});
      expect(withdrawals.map(withdrawalKey).sort()).toEqual(detectedBeforeFinalization.map(withdrawalKey).sort());
      expect(withdrawals.filter(w => !w.settled)).toEqual([]);
      for (const { scenario, operation, portal } of executed) {
        // A direct operation targets the migration subsidy, so the replay calls the source portal itself.
        const error = await replayErrorName(publicClient, portal, `0x${operation.calldata.toString('hex')}`);
        expect({ scenario: scenario.id, error }).toEqual({
          scenario: scenario.id,
          error: REPLAY_ERROR[scenario.recovery],
        });
      }
    });
  });
});
