import { AztecAddress } from '@aztec/aztec.js/addresses';
import { getLogger, getPrivateKeyFromIndex } from '@aztec/end-to-end/fixtures/utils.js';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import { MockOperationAbi, MockOperationBytecode, deployOperationExecutor } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Abi, type Address, type Hex, encodeFunctionData, encodePacked, getContract, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const REWARD = 10n ** 18n;
/** The l1-operations mode never touches the portal; the deployment env manifest just needs a syntactically valid address. */
const DUMMY_PORTAL = '0x0000000000000000000000000000000000000001' as Address;

describe('e2e_l1_operation_relayer_submission', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'discovers a broadcast L1 operation from the pending chain and executes it through the OperationExecutor',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);

      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });

      // L1 side: payout token, a reward-paying operation target, and the executor the relayer submits through.
      const token = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Oxide E2E USD',
        'oUSD',
        l1Client.account.address,
      ]);
      const tokenContract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
      const operation = await deploy(l1Client, MockOperationAbi, MockOperationBytecode, [token, REWARD]);
      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;
      await waitForL1(l1Client, await tokenContract.write.mint([operation, REWARD]));

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-op-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: DUMMY_PORTAL,
        l2Token: AztecAddress.ZERO.toString(),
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
          rollupVersion: BigInt(rollupVersion),
          sipaBroadcaster: broadcaster.address.toString(),
          operationExecutor: executor,
        });

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          version: 'local',
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          resolverScope: 'all',
          resolverAllowlist: [],
          workerId: 'e2e-l1-operation-relayer',
          leaseTtlMs: 30_000,
          depositPollIntervalMs: 10_000,
          disableSubmission: false,
          // Profit policy is not this test's subject; run with the profit check off, matching the deploy default.
          allowUnprofitable: true,
          l1OperationsPollIntervalMs: 5_000,
          // No executor override: the relayer defaults to the manifest entry's operationExecutor.
          l1OperationsSubmission: {
            retryBackoffMs: 0,
            maxRetries: 10,
          },
        };

        relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
          relayerError = err;
        });

        const runCalldata = Buffer.from(
          encodeFunctionData({ abi: MockOperationAbi, functionName: 'run' }).slice(2),
          'hex',
        );
        const { receipt: broadcastReceipt } = await broadcastL1Operation(
          broadcaster,
          EthAddress.fromString(operation),
          EthAddress.fromString(token),
          runCalldata,
        ).send({ from: accounts[0] });
        logger.info(
          `L1 operation broadcast mined in L2 block ${broadcastReceipt.blockNumber} (${broadcastReceipt.txHash})`,
        );

        // Look the operation up by its content hash: the relayer discovers from the pending (unproven) chain —
        // no prover node runs in this setup, so the proven tip never advances — and can run the full
        // discover -> quote -> execute loop before the sender's own receipt poll resolves, so the row may
        // already be past `pending` by the time we first check.
        const operationId = keccak256(
          encodePacked(['address', 'address', 'bytes'], [operation, token, `0x${runCalldata.toString('hex')}` as Hex]),
        );
        const discovered = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return await store.getPendingL1Operation(operationId);
          },
          'L1 operation discovery from the broadcast tx',
          120,
          1,
        );

        expect(discovered.target.equals(EthAddress.fromString(operation))).toBe(true);
        expect(discovered.payoutToken.equals(EthAddress.fromString(token))).toBe(true);
        expect(discovered.calldata.equals(runCalldata)).toBe(true);

        await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const current = await store.getPendingL1Operation(operationId);
            return current?.status === 'executed' ? true : undefined;
          },
          'L1 operation execution through the OperationExecutor',
          180,
          1,
        );

        const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
        expect(await tokenContract.read.balanceOf([relayerAddress])).toBe(REWARD);
        expect(await tokenContract.read.balanceOf([executor])).toBe(0n);
        expect(await tokenContract.read.balanceOf([operation])).toBe(0n);
        const executed = await getContract({
          address: operation,
          abi: MockOperationAbi,
          client: l1Client,
        }).read.executed();
        expect(executed).toBe(true);
        logger.info(`L1 operation executed; relayer ${relayerAddress} earned ${REWARD}`);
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

async function writeRelayerDeploymentEnvManifest(
  deploymentEnvManifestPath: string,
  args: { rollupVersion: bigint; sipaBroadcaster: string; operationExecutor: Address },
): Promise<void> {
  await writeFile(
    deploymentEnvManifestPath,
    JSON.stringify(
      {
        schemaVersion: '3',
        shared: { accountRegistry: EthAddress.ZERO.toString(), sipaFactory: EthAddress.ZERO.toString() },
        versions: {
          local: {
            current: {
              version: 'local',
              portal: DUMMY_PORTAL,
              l2Token: AztecAddress.ZERO.toString(),
              rollupVersion: String(args.rollupVersion),
              enclaveUrl: '',
              l2SipaBroadcaster: args.sipaBroadcaster,
              operationExecutor: args.operationExecutor,
              plainWithdrawalExecutor: args.operationExecutor,
              fpcFunder: EthAddress.ZERO.toString(),
            },
            history: [],
          },
        },
      },
      null,
      2,
    ),
  );
}

function getL1RpcUrl(rollupSetup: RollupSetup): string {
  const url = rollupSetup.context.config.l1RpcUrls?.[0];
  if (!url) {
    throw new Error('Rollup setup did not expose an L1 RPC URL');
  }
  return url;
}

function getL1PrivateKey(index: number): Hex {
  const privateKey = getPrivateKeyFromIndex(index);
  if (!privateKey) {
    throw new Error(`Could not derive Anvil private key at index ${index}`);
  }
  return `0x${privateKey.toString('hex')}` as Hex;
}

function assertRelayerHealthy(error: unknown): void {
  if (error instanceof Error) {
    throw error;
  }
  if (error) {
    throw new Error('Relayer failed with a non-Error rejection');
  }
}

async function deploy(
  l1Client: ExtendedViemWalletClient,
  abi: Abi,
  bytecode: Hex,
  args: unknown[] = [],
): Promise<Address> {
  const { address } = await deployL1Contract(l1Client, abi, bytecode, args);
  return address.toString() as Address;
}

async function waitForL1(l1Client: ExtendedViemWalletClient, txHash: Hex): Promise<void> {
  const receipt = await l1Client.waitForTransactionReceipt({ hash: txHash });
  expect(receipt.status).toBe('success');
}
