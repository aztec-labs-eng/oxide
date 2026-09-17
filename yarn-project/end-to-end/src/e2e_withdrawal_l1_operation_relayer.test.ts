import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';

import { decodeWithdrawalOperation, deployOperationExecutor, encodeWithdrawalOperation } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { fromInitiation } from '@oxide/oxide-client/withdrawal_record.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { writeRelayerDeploymentEnvManifest } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
// Both tips are nonzero, so a tip dropped or applied at the wrong stage shows in the balance assertions. The
// processor tip is the relayer's payout and clears the gas-priced `minPayout` at the stubbed 2000 USD/ETH feed.
const PROCESSOR_TIP = 100n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_withdrawal_l1_operation_relayer', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'holds the broadcast withdrawal until its message is in the Outbox, then settles it through the executor',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, rollupVersion } = deployL1ContractsValues;
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);
      const relayer = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);

      const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      const dai = EthAddress.fromString(portal.token.address);
      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-withdrawal-l1-op-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
      const store = await openSqliteStateStore(statePath, {
        chainId: BigInt(l1Client.chain.id),
        portal: portal.portal.address.toString() as Address,
        l2Token: portal.contract.address.toString(),
        rollupVersion: BigInt(rollupVersion),
        sipaBroadcaster: broadcaster.address.toString(),
      });
      const shutdownRelayer = new AbortController();
      const previousRelayerPrivateKey = process.env[relayerPrivateKeyEnvVar];
      let nodeHttpServer: AztecNodeRpcServer | undefined;
      let relayerError: unknown;
      let relayerPromise: Promise<void> | undefined;
      try {
        nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
        process.env[relayerPrivateKeyEnvVar] = relayerPrivateKey;
        await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
          portal: portal.portal.address.toString(),
          l2Token: portal.contract.address.toString(),
          rollupVersion: BigInt(rollupVersion),
          sipaBroadcaster: broadcaster.address.toString(),
          operationExecutor: executor,
        });

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          portal: EthAddress.fromString(portal.portal.address.toString()),
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          workerId: 'e2e-withdrawal-l1-operation-relayer',
          leaseTtlMs: 30_000,
          disableSubmission: false,
          // The production profit policy: the processor tip has to cover the relayer's own gas.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 5_000,
          l1OperationsSubmission: { retryBackoffMs: 0, maxRetries: 10 },
        };
        // The enclave the manifest would publish; the fixture's local signer stands in for it.
        relayerPromise = runRelayer(relayerConfig, {
          shutdownSignal: shutdownRelayer.signal,
          teeSigner: portal.signer,
        }).catch(err => {
          relayerError = err;
        });

        logger.info('Alice deposits');
        const [alice] = accounts;
        const sharedSecretSalt = Fr.random();
        const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

        logger.info('Alice submits the burn + broadcast as one L2 tx');
        // The wallet broadcasts the withdrawal itself, right after the TEE signs it: the calldata carries the
        // whole record, so the relayer never reads the burn tx.
        const initiation = await portal
          .withdrawOps(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP)
          .submit(alice, undefined, {
            broadcaster,
            pool: portal.pool.address,
            portal: portal.portal.address,
            subsidyManager: portal.withdrawalSubsidyManagerAddress,
            payoutToken: dai,
          });
        const { receipt } = initiation;

        const withdrawal = fromInitiation(initiation, 0);
        const broadcastCalldata = Buffer.from(
          encodeWithdrawalOperation({
            portal: portal.portal.address,
            subsidyManager: portal.withdrawalSubsidyManagerAddress,
            withdrawal,
          }).slice(2),
          'hex',
        );
        const operationId = computeL1OperationId({
          target: portal.pool.address,
          payoutToken: dai,
          calldata: broadcastCalldata,
          condition: L1OperationCondition.messageInOutbox(),
        });
        const discovered = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return await store.getPendingL1Operation(operationId);
          },
          'L1 operation discovery from the burn tx',
          120,
          1,
        );
        expect(discovered.target.equals(portal.pool.address)).toBe(true);
        expect(discovered.condition).toEqual(L1OperationCondition.messageInOutbox());
        // The discovered operation is the withdrawal: everything a finaliser needs rides in its calldata.
        expect(decodeWithdrawalOperation(discovered.calldata)).toEqual({
          portal: portal.portal.address,
          subsidyManager: portal.withdrawalSubsidyManagerAddress,
          withdrawal,
        });

        // No Outbox root covers the burn yet, so the operation is held `waiting`: no enclave call, no
        // simulation, no retry budget spent.
        expect(discovered.status).toBe('waiting');
        await sleep(2 * relayerConfig.l1OperationsPollIntervalMs!);
        const stillWaiting = (await store.getPendingL1Operation(operationId))!;
        expect(stillWaiting.status).toBe('waiting');
        expect(stillWaiting.attempts).toBe(0);
        expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);

        logger.info('Waiting for the burn to prove so the Outbox carries the message');
        await rollupSetup.waitForReceiptProven(receipt);

        await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const row = await store.getPendingL1Operation(operationId);
            return row?.status === 'executed' ? true : undefined;
          },
          'the withdrawal settling through the OperationExecutor',
          180,
          1,
        );

        // The portal paid Bob the net, the executor swept the processor tip to the relayer key, and the prover
        // tip stayed behind for the prover claim.
        expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP);
        expect(await portal.getPublicTokenBalance(relayer)).toBe(PROCESSOR_TIP);
        expect(await portal.getPublicTokenBalance(EthAddress.fromString(executor))).toBe(0n);
        expect(await portal.getPublicTokenBalance(portal.portal.address)).toBe(PROVER_TIP);
        logger.info(`Withdrawal settled; relayer ${relayer} earned ${PROCESSOR_TIP}`);
      } finally {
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
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});

function assertRelayerHealthy(error: unknown): void {
  if (error instanceof Error) {
    throw new Error(`Relayer failed: ${error.message}`);
  }
  if (error) {
    throw new Error('Relayer failed with a non-Error rejection');
  }
}
