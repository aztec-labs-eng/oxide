// The inter-rollup migration tests. For every source in `migration/sources.json`, they move user funds from that old
// deployment to the destination and spend them there.
//
// The source runs as a separate process from its own pinned artifact, with its own Aztec version. The test talks to it
// only through the protocol of `@oxide/migration-lib`: L1 addresses, chain data and calldata, as in production.
// Everything on this side is the destination: this checkout's rollup, portals, production relayer and wallet flows.
//
// Run it with `migration/test.sh`.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { SipaIntent, deployOperationExecutor } from '@oxide/l1-contracts';
import { type RequiredScenario, ScenarioChecklist, requiredScenarios } from '@oxide/migration-lib/scenarios.js';
import { parseSourceList, selectSources } from '@oxide/migration-lib/source_list.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, type PublicClient, createPublicClient, getAddress, http } from 'viem';

import {
  readCanonicalRollup,
  readPortalOwner,
  readPortalState,
  switchCanonicalRollup,
} from './test_utils/inter_rollup/cutover.js';
import {
  type DestinationDeposit,
  type DestinationPortal,
  Destinations,
} from './test_utils/inter_rollup/destinations.js';
import { type MigrationContext, step } from './test_utils/inter_rollup/migration_step.js';
import { SourceProcess } from './test_utils/inter_rollup/source_process.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice } from './test_utils/l1/gas.js';
import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1/l1.js';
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

if (SOURCES.length === 0) {
  throw new Error('The source list names no source, so the migration tests would test nothing');
}

/** The seed request of one scenario. */
function seedParams(s: RequiredScenario) {
  const base = { id: s.id, portal: s.portal, amount: String(s.amount) };
  switch (s.recovery) {
    case 'frozen-notes':
      return { ...base, recovery: s.recovery, notes: s.notes ?? 1 };
    case 'frozen-deposit':
    case 'unprocessed-deposit':
      return { ...base, recovery: s.recovery };
    case 'withdrawal':
      throw new Error(`Scenario ${s.id}: the migration tests do not run withdrawals yet`);
  }
}

describe.each(SOURCES)('migration from $id', source => {
  const required = requiredScenarios(source);
  const checklist = new ScenarioChecklist(required);
  const context: MigrationContext = { source: source.id, logDir: join(RUN_DIR, source.id) };

  let dest: RollupSetup;
  let publicClient: PublicClient;
  let sourceProcess: SourceProcess | undefined;
  let sourcePortals: Map<string, { portal: Address; underlying: Address }>;
  let destinations: Destinations;
  let operationExecutor: Address;
  let relayer: RelayerHarness | undefined;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // The artifact check does not need the destination, so a bad artifact fails before the destination starts.
    sourceProcess = await step(context, 'start the source runner from its pinned artifact', () =>
      SourceProcess.open(source, required, {
        artifactBaseUrl: ARTIFACT_BASE_URL,
        cacheDir: CACHE_DIR,
        logDir: context.logDir,
      }),
    );
    const runner = sourceProcess;

    dest = await step(context, 'start the destination rollup', () =>
      RollupSetup.create({
        numberOfAccounts: 1 + 2 * required.length,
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
      deployment.portals.map(p => [p.label, { portal: getAddress(p.portal), underlying: getAddress(p.underlying) }]),
    );
    const registry = getAddress(deployment.registry);

    await step(context, 'seed the source funds', () => runner.call('seed', { scenarios: required.map(seedParams) }));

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
        expect(found.noteCount).toBe(scenario.notes ?? 1);
        expect(BigInt(found.amount)).toBe(scenario.amount);
      }
    });

    await step(context, "start the destination's production relayer", async () => {
      operationExecutor = (await deployOperationExecutor(l1Client)).toString() as Address;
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
          readL1RpcUrl: getL1RpcUrl(dest),
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: RELAYER_KEY_ENV_VAR },
          disableSubmission: false,
          // The production profit policy. With no payout-token list, each worker accepts the token of its own
          // deployment: a recovery must pay out in its destination's underlying.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 1_000,
          l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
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
    // Both sides must agree on what the source encoded: the destination SIPA, the amount and the tip.
    expect(built.recovery).toBe(scenario.recovery);
    expect(getAddress(built.recipient)).toBe(getAddress(recipient));
    expect(BigInt(built.amount)).toBe(scenario.amount);
    expect(BigInt(built.relayerTip)).toBe(scenario.relayerTip);
    expect(getAddress(built.tipRecipient)).toBe(getAddress(operationExecutor));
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

  /** Waits for the sweep of `deposit`, claims the credited deposit on head, and spends a settled note from it. */
  async function claimAndSpend(
    scenarioContext: MigrationContext,
    deposit: DestinationDeposit,
    funded: bigint,
    [user, counterparty]: [AztecAddress, AztecAddress],
  ) {
    const { destination } = deposit;
    const credited = funded - (await destinations.sweepFee(SipaIntent.Deposit, destination));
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

  it.each(required.map((scenario, index) => ({ ...scenario, index })))(
    '$id: recovers on L1 through the destination relayer, then claims and spends the funds on the destination',
    async scenario => {
      const scenarioContext = { ...context, scenario: scenario.id };
      const { accounts } = dest.context;
      const users: [AztecAddress, AztecAddress] = [accounts[1 + 2 * scenario.index], accounts[2 + 2 * scenario.index]];
      const destination = destinations.forUnderlying(sourcePortals.get(scenario.portal)!.underlying);
      const deposit = await step(scenarioContext, 'derive the destination SIPA', () =>
        destinations.prepareDeposit(destination, users[0], { operationExecutor }),
      );
      const refunds = await buildRecovery(scenario, deposit.sipa, scenarioContext);
      // Each proof pays the tip once, to the destination executor.
      const tips = BigInt(refunds.length) * scenario.relayerTip;
      await step(scenarioContext, 'the destination relayer runs the refunds on the frozen source portal', async () => {
        const tipsBefore = await destinations.receivedBy(destination.underlying, operationExecutor);
        await relay(destination, users[0], refunds);
        expect(await destinations.receivedBy(destination.underlying, deposit.sipa)).toBe(scenario.amount - tips);
        expect((await destinations.receivedBy(destination.underlying, operationExecutor)) - tipsBefore).toBe(tips);
      });
      await step(scenarioContext, 'the destination relayer sweeps the SIPA into the destination portal', () =>
        relay(destination, users[0], [deposit.sweep]),
      );
      await claimAndSpend(scenarioContext, deposit, scenario.amount - tips, users);
      checklist.complete(scenario.id);
    },
    TIMEOUT,
  );

  it('ran every required scenario', () => {
    checklist.assertComplete();
  });
});
