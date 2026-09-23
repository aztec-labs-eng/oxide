import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { deployOperationExecutor, encodeWithdrawalBroadcast } from '@oxide/l1-contracts';
import type { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import {
  DEFAULT_FLASHBOTS_BLOCK_RANGE,
  type PendingL1Operation,
  type RunConfig,
  type SqliteStateStore,
  openSqliteStateStore,
  runRelayer,
} from '@oxide/oxide-relayer';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { type AztecNodeRpcServer, startAztecNodeRpcServer, stopAztecNodeRpcServer } from './aztec_node_rpc.js';
import { getL1PrivateKey, getL1RpcUrl } from './l1/l1.js';
import type { Portal } from './portal/portal.js';
import { FEED_ANSWER, FEED_DECIMALS } from './l1/price_feed_stub.js';
import { sdnFixtureUrl, startSdnFixtureServer, writeRelayerDeploymentEnvManifest } from './relayer_harness.js';
import type { RollupSetup } from './rollup/rollup_setup.js';

export const WITHDRAWAL_RELAYER_POLL_INTERVAL_MS = 5_000;

/** A running production relayer that settles the withdrawals of one portal. */
export interface WithdrawalRelayer {
  store: SqliteStateStore;
  relayer: EthAddress;
  executor: EthAddress;
  assertHealthy(): void;
  stop(): Promise<void>;
}

/**
 * Starts a relayer that settles withdrawals from `portal` at the production profit floor. With `pinned`, the relayer
 * is pinned to that other deployment and finds `portal` as a historical manifest entry.
 */
export async function startWithdrawalRelayer(
  rollupSetup: RollupSetup,
  portal: Portal,
  broadcaster: BroadcasterContract,
  pinned?: { portal: Portal; broadcaster: BroadcasterContract },
): Promise<WithdrawalRelayer> {
  const { l1Client, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
  const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayer = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);
  const executor = (await deployOperationExecutor(l1Client)).toString() as Address;
  const primaryPortal = pinned?.portal ?? portal;
  const primaryBroadcaster = pinned?.broadcaster ?? broadcaster;

  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-withdrawal-l1-op-e2e-'));
  const stateTemplate = path.join(dir, 'state-{portal}.sqlite');
  const statePath = stateTemplate.replace('{portal}', portal.portal.address.toString().toLowerCase());
  const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
  const store = await openSqliteStateStore(statePath, {
    chainId: BigInt(l1Client.chain.id),
    portal: portal.portal.address.toString() as Address,
    l2Token: portal.contract.address.toString(),
    rollupVersion: BigInt(rollupVersion),
    broadcaster: broadcaster.address.toString(),
  }).catch(async err => {
    await rm(dir, { recursive: true, force: true });
    throw err;
  });
  const shutdownRelayer = new AbortController();
  const previousRelayerPrivateKey = process.env[relayerPrivateKeyEnvVar];
  let nodeHttpServer: AztecNodeRpcServer | undefined;
  let sdnServer: Server | undefined;
  let relayerError: unknown;
  let relayerPromise: Promise<void> | undefined;

  const stop = async () => {
    shutdownRelayer.abort();
    await relayerPromise;
    if (previousRelayerPrivateKey === undefined) {
      delete process.env[relayerPrivateKeyEnvVar];
    } else {
      process.env[relayerPrivateKeyEnvVar] = previousRelayerPrivateKey;
    }
    if (nodeHttpServer) {
      await stopAztecNodeRpcServer(nodeHttpServer);
    }
    sdnServer?.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  };

  try {
    nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
    sdnServer = await startSdnFixtureServer();
    process.env[relayerPrivateKeyEnvVar] = relayerPrivateKey;
    await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
      portal: primaryPortal.portal.address.toString(),
      l2Token: primaryPortal.contract.address.toString(),
      rollupVersion: BigInt(rollupVersion),
      broadcaster: primaryBroadcaster.address.toString(),
      operationExecutor: executor,
      // The relayer rebuilds the payloads itself, so it settles only withdrawals through the executor it knows.
      plainWithdrawalExecutor: primaryPortal.plainWithdrawalExecutorAddress.toString(),
      withdrawalSubsidy: primaryPortal.withdrawalSubsidyAddress.toString(),
      proverSubsidy: primaryPortal.proverSubsidyAddress.toString(),
    });

    if (pinned) {
      const manifest = JSON.parse(await readFile(deploymentEnvManifestPath, 'utf8'));
      manifest.deployments.push({
        ...manifest.deployments[0],
        label: 'a-different-name',
        withdrawalProtocol: 'l1-operation',
        portal: portal.portal.address.toString(),
        l2Token: portal.contract.address.toString(),
        l2Broadcaster: broadcaster.address.toString(),
        plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
        withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
        proverSubsidy: portal.proverSubsidyAddress.toString(),
      });
      await writeFile(deploymentEnvManifestPath, JSON.stringify(manifest));
    }

    const relayerConfig: RunConfig = {
      deploymentEnvManifestUrl: deploymentEnvManifestPath,
      portal: primaryPortal.portal.address,
      readL1RpcUrl: getL1RpcUrl(rollupSetup),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      aztecNodeUrl: nodeHttpServer.url,
      modes: ['l1-operations'],
      signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
      state: { backend: 'sqlite', sqlitePath: stateTemplate },
      sdnUrl: sdnFixtureUrl(sdnServer),
      disableSubmission: false,
      // The production profit policy: the processor tip has to cover the relayer's own gas.
      allowUnprofitable: false,
      l1OperationsPollIntervalMs: WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
      l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
    };
    // Only the portal under test submits a withdrawal; the other worker stays idle.
    relayerPromise = runRelayer(relayerConfig, {
      shutdownSignal: shutdownRelayer.signal,
      teeSigner: portal.signer,
    }).catch(err => {
      relayerError = err;
    });
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    store,
    relayer,
    executor: EthAddress.fromString(executor),
    assertHealthy: () => assertRelayerHealthy(relayerError),
    stop,
  };
}

/** The first account deposits `amount` into `portal` and stores the note on L2. */
export async function depositToAlice(rollupSetup: RollupSetup, portal: Portal, amount: bigint): Promise<void> {
  const [alice] = rollupSetup.context.accounts;
  const sharedSecretSalt = Fr.random();
  const { event } = await portal.deposit(alice, amount, sharedSecretSalt);
  const { leafIndex: messageLeafIndex, messageKey } = event!;
  await rollupSetup.makeInboxMessageConsumable(messageKey);
  await portal.storeDeposit(alice, amount, sharedSecretSalt, messageLeafIndex);
}

/**
 * The first account burns `amount` to `l1Recipient` and broadcasts the withdrawal as one L2 tx. The broadcast carries
 * no withdrawal fields: it pins the Portal and the `withdraw` selector, and the relayer rebuilds the call in full
 * once the burn's message is consumable.
 */
export async function withdrawWithBroadcast(
  rollupSetup: RollupSetup,
  portal: Portal,
  broadcaster: BroadcasterContract,
  withdrawal: { l1Recipient: EthAddress; amount: bigint; processorTip: bigint; proverTip: bigint },
): Promise<{ operationId: Hex; broadcastCalldata: Buffer; receipt: TxReceipt }> {
  const [alice] = rollupSetup.context.accounts;
  const broadcastCalldata = Buffer.from(encodeWithdrawalBroadcast().slice(2), 'hex');
  const operation = {
    target: portal.portal.address,
    payoutToken: EthAddress.fromString(portal.token.address),
    calldata: broadcastCalldata,
    condition: L1OperationCondition.messageInOutbox(),
  };
  const { receipt } = await portal
    .withdrawOps(alice, withdrawal.l1Recipient, withdrawal.amount, withdrawal.processorTip, withdrawal.proverTip)
    .submit(alice, [broadcastL1Operation(broadcaster, operation)]);
  return { operationId: computeL1OperationId(operation, receipt.txHash), broadcastCalldata, receipt };
}

/** Waits for the relayer to store the operation in a state `predicate` accepts. */
export async function waitForRow(
  relayer: WithdrawalRelayer,
  operationId: Hex,
  description: string,
  predicate: (row: PendingL1Operation) => boolean = () => true,
): Promise<PendingL1Operation> {
  return await retryUntil(
    async () => {
      relayer.assertHealthy();
      const row = await relayer.store.getPendingL1Operation(operationId);
      return row && predicate(row) ? row : undefined;
    },
    description,
    180,
    1,
  );
}

/** What `gasUsed` at `gasPrice` is worth in the USD-pegged 18-decimal portal token, at the stubbed feed. */
export function gasCostInToken(gasUsed: bigint, gasPrice: bigint): bigint {
  return (gasUsed * gasPrice * FEED_ANSWER) / 10n ** BigInt(FEED_DECIMALS);
}

function assertRelayerHealthy(error: unknown): void {
  if (error instanceof Error) {
    throw new Error(`Relayer failed: ${error.message}`);
  }
  if (error) {
    throw new Error('Relayer failed with a non-Error rejection');
  }
}
