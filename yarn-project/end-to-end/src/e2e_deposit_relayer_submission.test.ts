import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger, getPrivateKeyFromIndex } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  AccountRegistryAbi,
  DepositFeeStoreAbi,
  DepositSubsidyManagerAbi,
  MockV3AggregatorAbi,
  MockV3AggregatorBytecode,
  MockVerifierAbi,
  MockVerifierBytecode,
  PoolContract,
  deployAccountRegistryAndSIPAFactory,
  deployDepositFeeStore,
  deployDepositSubsidyManager,
  deployOperationExecutor,
  deployOxidePortal,
  deployPool,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { CHEAPEST_SIPA_SWEEP_GAS } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Address, type Hex, createPublicClient, getContract, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const MAX_UINT256 = (1n << 256n) - 1n;
const TOKEN_MINT_AMOUNT = 10n * 10n ** 18n;
const DEPOSIT_AMOUNT = 10n ** 18n;
// SUBSIDY_MIN_PROFIT equals the store fee — the largest value the manager's farming gate quotes for — so the
// profit and fee legs cancel and the subsidy is exactly the basefee-priced gas leg, nonzero at any positive
// basefee; the manager's `release` transfer then lands inside the measured warm sweep. The max cap and budget
// are generous so neither binds across the two sweeps.
const SUBSIDY_MIN_PROFIT = 25n * 10n ** 16n;
const SUBSIDY_MAX = 100n * 10n ** 18n;
const SUBSIDY_BUDGET = 100n * 10n ** 18n;
const FEED_DECIMALS = 8n;
const FEED_ANSWER = 2500n * 10n ** FEED_DECIMALS;
const TOKEN_DECIMALS = 18n;
const RESOLVER_URL = 'http://resolver.local.invalid';
// The registry only accepts on-curve public keys. This test never resolves a name, so the resolver record just
// needs some valid point: the secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

interface DeployedDepositL1 {
  token: Address;
  verifier: Address;
  registry: Address;
  depositPool: Address;
  depositFeeStore: Address;
  portal: Address;
  resolver: Address;
  depositSubsidyManager: Address;
}

describe('e2e_deposit_relayer_submission', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'allowUnprofitable: discovers a SIPA, sweeps it unwrapped through Multicall3, then re-sweeps a warm top-up within the pinned gas band',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const l1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);

      await deployMulticall3(l1Client, logger);
      await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);

      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });

      const l1 = await deployDepositL1(l1Client, {
        l1RpcUrl,
        sipaBroadcaster: broadcaster.address.toField(),
        aztec: {
          rollup: l1ContractAddresses.rollupAddress.toString() as Address,
          registry: l1ContractAddresses.registryAddress.toString() as Address,
          rollupVersion: BigInt(rollupVersion),
        },
      });

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const envRegistryPath = path.join(dir, 'env-registry.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: l1.portal,
        l2Token: AztecAddress.ZERO.toString(),
        rollupVersion: BigInt(rollupVersion),
        registry: l1.registry,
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
        await writeRelayerEnvRegistry(envRegistryPath, {
          portal: l1.portal,
          rollupVersion: BigInt(rollupVersion),
          registry: l1.registry,
          sipaBroadcaster: broadcaster.address.toString(),
        });

        const relayerConfig: RunConfig = {
          envRegistryUrl: envRegistryPath,
          version: 'local',
          l1RpcUrl,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['deposits'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          resolverScope: 'allowlist',
          resolverAllowlist: [EthAddress.fromString(l1.resolver)],
          depositPollIntervalMs: 10_000,
          disableSubmission: false,
          gasSafetyMultiplier: 1.2,
          // Unwrapped mode: sweeps go straight to Multicall3/the SIPA with the reward paid to the signer, so
          // the warm re-sweep below stays in the cheapest-path regime CHEAPEST_SIPA_SWEEP_GAS prices.
          allowUnprofitable: true,
          depositSubmission: {
            depositSubsidyManager: EthAddress.fromString(l1.depositSubsidyManager),
            retryBackoffMs: 0,
          },
        };

        relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
          relayerError = err;
        });

        const recipient = accounts[1];
        const sharedSecretSalt = Fr.random();
        const recoveryAddress = EthAddress.fromString(l1Client.account.address);
        const expectedRecipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);

        await broadcaster.methods
          .broadcast_sipa(
            recipient,
            sharedSecretSalt,
            recoveryAddress,
            EthAddress.fromString(l1.depositPool),
            EthAddress.fromString(l1.depositFeeStore),
            true, // Resweepable: the warm re-sweep below is the cheapest-path regime the gas constant prices.
          )
          .send({ from: recipient });

        const known = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const sipas = await store.listKnownSIPAs();
            return sipas.length === 1 ? sipas[0] : undefined;
          },
          'SIPA discovery from SIPABroadcaster private log',
          120,
          1,
        );

        expect(known.recipientCommitment.toString()).toBe(expectedRecipientCommitment.toString());
        expect(known.recoveryAddress.equals(recoveryAddress)).toBe(true);
        expect(known.depositPool.equals(EthAddress.fromString(l1.depositPool))).toBe(true);
        expect(known.sipa.toString()).toMatch(/^0x[0-9a-fA-F]{40}$/);
        await expectNoContractCode(l1Client, known.sipa.toString());

        const token = getContract({ address: l1.token, abi: TestERC20Abi, client: l1Client });
        await waitForL1(l1Client, await token.write.transfer([known.sipa.toString(), DEPOSIT_AMOUNT]));

        const sweepTarget = { sipa: known.sipa, token: EthAddress.fromString(l1.token) };
        // A sweep tx is recognized by its `to`: the deploy+sweep bundle targets Multicall3, a warm re-sweep the SIPA.
        const findSweepReceipt = async (expectedTo: string) => {
          assertRelayerHealthy(relayerError);
          const matches = (receipt: { status: string; to: Address | null }) =>
            receipt.status === 'success' && receipt.to?.toLowerCase() === expectedTo.toLowerCase();
          const link = await store.getDepositTxLink(sweepTarget);
          if (link) {
            try {
              const pending = await l1Client.getTransactionReceipt({ hash: link.txHash });
              if (matches(pending)) {
                return pending;
              }
            } catch {
              // Not mined yet; fall through to the state scan.
            }
          }

          for (const account of await store.getAllAccounts()) {
            for (const state of await store.loadStates(account)) {
              if (state.status !== TxUtilsState.MINED || state.receipt?.status !== 'success') {
                continue;
              }
              const txHash = state.txHashes.at(-1);
              if (!txHash) {
                continue;
              }
              try {
                const mined = await l1Client.getTransactionReceipt({ hash: txHash });
                if (matches(mined)) {
                  return mined;
                }
              } catch {
                continue;
              }
            }
          }
          return undefined;
        };
        const receipt = await retryUntil(
          () => findSweepReceipt(MULTI_CALL_3_ADDRESS),
          'SIPA sweep confirmation',
          120,
          1,
        );

        expect(receipt.status).toBe('success');
        expect(receipt.to?.toLowerCase()).toBe(MULTI_CALL_3_ADDRESS.toLowerCase());
        await expectContractCode(l1Client, known.sipa.toString());
        expect(await token.read.balanceOf([known.sipa.toString()])).toBe(0n);
        const depositFee = await getContract({
          address: l1.depositFeeStore,
          abi: DepositFeeStoreAbi,
          client: l1Client,
        }).read.depositFee([l1.token]);
        // The subsidy is deterministic per sweep: depositSubsidy saw exactly the receipt block's basefee.
        const expectedSubsidy = (basefee: bigint, managerBalance: bigint): bigint => {
          if (depositFee < SUBSIDY_MIN_PROFIT) {
            return 0n;
          }
          const gasCost =
            (BigInt(CHEAPEST_SIPA_SWEEP_GAS) * basefee * FEED_ANSWER * 10n ** TOKEN_DECIMALS) /
            (10n ** 18n * 10n ** FEED_DECIMALS);
          const minRelayerPayout = gasCost + SUBSIDY_MIN_PROFIT;
          if (minRelayerPayout <= depositFee) {
            return 0n;
          }
          const subsidy = bigIntMin(minRelayerPayout - depositFee, SUBSIDY_MAX);
          return bigIntMin(subsidy, managerBalance);
        };
        const basefeeOf = async (blockNumber: bigint) => (await l1Client.getBlock({ blockNumber })).baseFeePerGas ?? 0n;
        const s1 = expectedSubsidy(await basefeeOf(receipt.blockNumber), SUBSIDY_BUDGET);
        expect(s1).toBeGreaterThan(0n);
        expect(await token.read.balanceOf([l1.portal])).toBe(DEPOSIT_AMOUNT - depositFee);
        // The relayer earns the sender fee plus the manager's grant.
        const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
        expect(await token.read.balanceOf([relayerAddress])).toBe(depositFee + s1);
        expect(await token.read.balanceOf([l1.depositSubsidyManager])).toBe(SUBSIDY_BUDGET - s1);

        // Second, warm sweep of the same SIPA: the first sweep left the portal, relayer, and manager slots in the
        // nonzero steady state, so this direct (no Multicall3) re-sweep is the cheapest-path regime CHEAPEST_SIPA_SWEEP_GAS
        // prices.
        await waitForL1(l1Client, await token.write.transfer([known.sipa.toString(), DEPOSIT_AMOUNT]));
        const receipt2 = await retryUntil(
          () => findSweepReceipt(known.sipa.toString()),
          'warm SIPA re-sweep confirmation',
          120,
          1,
        );

        const s2 = expectedSubsidy(await basefeeOf(receipt2.blockNumber), SUBSIDY_BUDGET - s1);
        expect(s2).toBeGreaterThan(0n);
        expect(await token.read.balanceOf([known.sipa.toString()])).toBe(0n);
        expect(await token.read.balanceOf([l1.portal])).toBe(2n * (DEPOSIT_AMOUNT - depositFee));
        expect(await token.read.balanceOf([relayerAddress])).toBe(2n * depositFee + s1 + s2);
        expect(await token.read.balanceOf([l1.depositSubsidyManager])).toBe(SUBSIDY_BUDGET - s1 - s2);

        // Drift guard: the single-tx re-sweep marginal (intrinsic excluded) is the batched amortized cost the
        // constant tracks plus this measurement's cold-SLOAD premiums, so it lands at or above
        // CHEAPEST_SIPA_SWEEP_GAS and within 6% of it. Below → lower the constant; above → raise it.
        const marginal = receipt2.gasUsed - 21_000n;
        logger.info(
          `Warm re-sweep gasUsed=${receipt2.gasUsed}, marginal=${marginal}, CHEAPEST_SIPA_SWEEP_GAS=${CHEAPEST_SIPA_SWEEP_GAS}`,
        );
        expect(marginal).toBeGreaterThanOrEqual(BigInt(CHEAPEST_SIPA_SWEEP_GAS));
        expect(marginal).toBeLessThanOrEqual((BigInt(CHEAPEST_SIPA_SWEEP_GAS) * 106n) / 100n);

        await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return (await store.listPendingSIPASweeps()).length === 0 ? true : undefined;
          },
          'pending SIPA sweep cleanup',
          120,
          1,
        );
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

  it(
    'default mode: wraps the sweep in the OperationExecutor via the submission RPC and pays the signer EOA',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const l1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY_WRAPPED';
      const relayerPrivateKey = getL1PrivateKey(8);

      await deployMulticall3(l1Client, logger);
      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });

      const l1 = await deployDepositL1(l1Client, {
        l1RpcUrl,
        sipaBroadcaster: broadcaster.address.toField(),
        aztec: {
          rollup: l1ContractAddresses.rollupAddress.toString() as Address,
          registry: l1ContractAddresses.registryAddress.toString() as Address,
          rollupVersion: BigInt(rollupVersion),
        },
      });
      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-e2e-wrapped-'));
      const statePath = path.join(dir, 'state.sqlite');
      const envRegistryPath = path.join(dir, 'env-registry.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: l1.portal,
        l2Token: AztecAddress.ZERO.toString(),
        rollupVersion: BigInt(rollupVersion),
        registry: l1.registry,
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
        await writeRelayerEnvRegistry(envRegistryPath, {
          portal: l1.portal,
          rollupVersion: BigInt(rollupVersion),
          registry: l1.registry,
          sipaBroadcaster: broadcaster.address.toString(),
          operationExecutor: executor,
        });

        const relayerConfig: RunConfig = {
          envRegistryUrl: envRegistryPath,
          version: 'local',
          l1RpcUrl,
          aztecNodeUrl: nodeHttpServer.url,
          // Route raw sends through the "submission RPC" (the same anvil node): exercises the routing
          // transport and the inclusion-serialized send queue on a real chain.
          submissionRpcUrl: l1RpcUrl,
          modes: ['deposits'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          resolverScope: 'allowlist',
          resolverAllowlist: [EthAddress.fromString(l1.resolver)],
          depositPollIntervalMs: 10_000,
          disableSubmission: false,
          gasSafetyMultiplier: 1.2,
          // Default mode: the sweep reward routes to the executor, which asserts a positive payout and
          // sweeps it to the signer.
          allowUnprofitable: false,
          depositSubmission: {
            depositSubsidyManager: EthAddress.fromString(l1.depositSubsidyManager),
            retryBackoffMs: 0,
          },
        };

        relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
          relayerError = err;
        });

        const recipient = accounts[1];
        const sharedSecretSalt = Fr.random();
        const recoveryAddress = EthAddress.fromString(l1Client.account.address);
        await broadcaster.methods
          .broadcast_sipa(
            recipient,
            sharedSecretSalt,
            recoveryAddress,
            EthAddress.fromString(l1.depositPool),
            EthAddress.fromString(l1.depositFeeStore),
            true,
          )
          .send({ from: recipient });

        const known = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const sipas = await store.listKnownSIPAs();
            return sipas.length === 1 ? sipas[0] : undefined;
          },
          'SIPA discovery from SIPABroadcaster private log',
          120,
          1,
        );

        const token = getContract({ address: l1.token, abi: TestERC20Abi, client: l1Client });
        await waitForL1(l1Client, await token.write.transfer([known.sipa.toString(), DEPOSIT_AMOUNT]));

        // The wrapped deploy+sweep targets the executor, never Multicall3 or the SIPA directly.
        const receipt = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            for (const account of await store.getAllAccounts()) {
              for (const state of await store.loadStates(account)) {
                if (state.status !== TxUtilsState.MINED || state.receipt?.status !== 'success') {
                  continue;
                }
                const txHash = state.txHashes.at(-1);
                if (!txHash) {
                  continue;
                }
                try {
                  const mined = await l1Client.getTransactionReceipt({ hash: txHash });
                  if (mined.status === 'success') {
                    return mined;
                  }
                } catch {
                  continue;
                }
              }
            }
            return undefined;
          },
          'wrapped SIPA sweep confirmation',
          120,
          1,
        );

        expect(receipt.to?.toLowerCase()).toBe(executor.toLowerCase());
        await expectContractCode(l1Client, known.sipa.toString());
        expect(await token.read.balanceOf([known.sipa.toString()])).toBe(0n);

        const depositFee = await getContract({
          address: l1.depositFeeStore,
          abi: DepositFeeStoreAbi,
          client: l1Client,
        }).read.depositFee([l1.token]);
        expect(await token.read.balanceOf([l1.portal])).toBe(DEPOSIT_AMOUNT - depositFee);
        // The executor swept the whole payout (fee + subsidy) to the signer EOA and kept nothing.
        const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
        const relayerBalance = await token.read.balanceOf([relayerAddress]);
        expect(relayerBalance).toBeGreaterThanOrEqual(depositFee);
        expect(await token.read.balanceOf([executor])).toBe(0n);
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

async function writeRelayerEnvRegistry(
  envRegistryPath: string,
  args: {
    portal: Address;
    rollupVersion: bigint;
    registry: Address;
    sipaBroadcaster: string;
    operationExecutor?: Address;
  },
): Promise<void> {
  await writeFile(
    envRegistryPath,
    JSON.stringify(
      {
        schemaVersion: '3',
        shared: {
          accountRegistry: args.registry,
        },
        versions: {
          local: {
            current: {
              version: 'local',
              portal: args.portal,
              l2Token: AztecAddress.ZERO.toString(),
              rollupVersion: String(args.rollupVersion),
              enclaveUrl: '',
              l2SipaBroadcaster: args.sipaBroadcaster,
              // The registry reader requires an executor entry even when the relayer runs unwrapped.
              operationExecutor: args.operationExecutor ?? '0x0000000000000000000000000000000000000001',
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

function bigIntMin(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function assertRelayerHealthy(error: unknown): void {
  if (error instanceof Error) {
    throw error;
  }
  if (error) {
    throw new Error('Relayer failed with a non-Error rejection');
  }
}

async function deployDepositL1(
  l1Client: ExtendedViemWalletClient,
  args: {
    l1RpcUrl: string;
    sipaBroadcaster: Fr;
    aztec: {
      /** Used for the Pool constructor; the portal resolves its own rollup from the registry. */
      rollup: Address;
      registry: Address;
      rollupVersion: bigint;
    };
  },
): Promise<DeployedDepositL1> {
  if (!l1Client.chain) {
    throw new Error('L1 client does not expose a chain');
  }
  const publicClient = createPublicClient({
    chain: l1Client.chain,
    transport: http(args.l1RpcUrl),
    ccipRead: false,
  });
  const token = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
    'Oxide E2E USD',
    'oUSD',
    l1Client.account.address,
  ]);
  const tokenContract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
  await waitForL1(l1Client, await tokenContract.write.mint([l1Client.account.address, TOKEN_MINT_AMOUNT]));

  const verifier = await deploy(l1Client, MockVerifierAbi, MockVerifierBytecode);
  const { accountRegistry: registry } = await deployAccountRegistryAndSIPAFactory(
    l1Client,
    publicClient,
    verifier,
    l1Client.account.address,
  );
  const owner = EthAddress.fromString(l1Client.account.address);
  const depositPool = await deployPool(
    l1Client,
    EthAddress.fromString(args.aztec.rollup),
    owner,
    EthAddress.fromString(registry),
  );
  const depositPoolAddress = depositPool.toString() as Address;
  const depositFeeStore = await deployDepositFeeStore(l1Client);
  const depositFeeStoreAddress = depositFeeStore.toString() as Address;
  const portal = await deployOxidePortal(l1Client, {
    owner,
    pool: depositPool,
    certManager: EthAddress.fromString(verifier),
    nitroValidator: EthAddress.fromString(verifier),
    underlying: EthAddress.fromString(token),
    registry: EthAddress.fromString(args.aztec.registry),
    rollupVersion: args.aztec.rollupVersion,
    verifiers: {
      frozenNotes: EthAddress.fromString(verifier),
      frozenDeposit: EthAddress.fromString(verifier),
      unprocessedDeposit: EthAddress.fromString(verifier),
    },
    rate: 0n,
    globalLimit: MAX_UINT256,
  });

  await portal.initialize(args.sipaBroadcaster, { waitForReceipt: true });
  const portalAddress = portal.address.toString() as Address;
  const pool = new PoolContract(l1Client, depositPool);
  await pool.registerPortal(portal.address, { waitForReceipt: true });
  const priceFeed = await deploy(l1Client, MockV3AggregatorAbi, MockV3AggregatorBytecode, [
    Number(FEED_DECIMALS),
    FEED_ANSWER,
  ]);
  const depositSubsidyManager = (
    await deployDepositSubsidyManager(
      l1Client,
      owner,
      EthAddress.fromString(portalAddress),
      EthAddress.fromString(priceFeed),
    )
  ).toString() as Address;
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: depositSubsidyManager,
      abi: DepositSubsidyManagerAbi,
      functionName: 'setDepositConfig',
      args: [SUBSIDY_MIN_PROFIT, SUBSIDY_MAX, SUBSIDY_MIN_PROFIT],
    }),
  );
  await waitForL1(l1Client, await tokenContract.write.mint([depositSubsidyManager, SUBSIDY_BUDGET]));
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: registry,
      abi: AccountRegistryAbi,
      functionName: 'resolverSignup',
      args: [
        {
          publicKey: SECP256K1_G,
          l2Address: `0x${'11'.repeat(32)}`,
          url: RESOLVER_URL,
          depositPool: depositPoolAddress,
          depositFeeStore: depositFeeStoreAddress,
        },
      ],
    }),
  );

  return {
    token,
    verifier,
    registry,
    depositPool: depositPoolAddress,
    depositFeeStore: depositFeeStoreAddress,
    portal: portalAddress,
    resolver: l1Client.account.address,
    depositSubsidyManager,
  };
}

async function deploy(
  l1Client: ExtendedViemWalletClient,
  abi: readonly unknown[],
  bytecode: Hex,
  args: readonly unknown[] = [],
): Promise<Address> {
  const { address } = await deployL1Contract(l1Client, abi, bytecode, args);
  return address.toString() as Address;
}

async function waitForL1(l1Client: ExtendedViemWalletClient, hash: Hex): Promise<void> {
  const receipt = await l1Client.waitForTransactionReceipt({ hash });
  expect(receipt.status).toBe('success');
}

async function expectContractCode(l1Client: ExtendedViemWalletClient, address: Address): Promise<void> {
  const code = await l1Client.getCode({ address });
  expect(code).toBeDefined();
  expect(code).not.toBe('0x');
}

async function expectNoContractCode(l1Client: ExtendedViemWalletClient, address: Address): Promise<void> {
  const code = await l1Client.getCode({ address });
  expect(code === undefined || code === '0x').toBe(true);
}
