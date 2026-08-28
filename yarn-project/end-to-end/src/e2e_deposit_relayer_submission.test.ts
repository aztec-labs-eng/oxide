import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger, getPrivateKeyFromIndex } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  AccountRegistryAbi,
  DepositFeeStoreAbi,
  DepositGatewayAbi,
  DepositSubsidyManagerAbi,
  MockVerifierAbi,
  MockVerifierBytecode,
  PoolContract,
  SIPAFactoryAbi,
  deployAccountRegistryStack,
  deployDepositFeeStore,
  deployDepositGateway,
  deployDepositSubsidyManager,
  deployOxidePortal,
  deployPool,
  encodeDepositIntentData,
  encodeIntentPayload,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import { CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type Address,
  type Hex,
  bytesToHex,
  createPublicClient,
  getContract,
  http,
  keccak256,
  parseAbiItem,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { FEED_ANSWER, FEED_DECIMALS } from './test_utils/price_feed_stub.js';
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
  sipaFactory: Address;
  depositPool: Address;
  depositFeeStore: Address;
  portal: Address;
  resolverOperator: Address;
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
    'relays a SIPA deposit and checks the cheapest permissionless deposit gas bound',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);

      await deployMulticall3(l1Client, logger);
      await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);

      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });

      const l1 = await deployDepositL1(l1Client, {
        l1RpcUrl: readL1RpcUrl,
        sipaBroadcaster: broadcaster.address.toField(),
        priceFeed: rollupSetup.priceFeed,
        aztec: {
          rollup: l1ContractAddresses.rollupAddress.toString() as Address,
          registry: l1ContractAddresses.registryAddress.toString() as Address,
          rollupVersion: BigInt(rollupVersion),
        },
      });

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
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
        await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
          portal: l1.portal,
          rollupVersion: BigInt(rollupVersion),
          registry: l1.registry,
          sipaFactory: l1.sipaFactory,
          sipaBroadcaster: broadcaster.address.toString(),
        });

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          version: 'local',
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['deposits'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          resolverScope: 'allowlist',
          resolverAllowlist: [EthAddress.fromString(l1.resolverOperator)],
          workerId: 'e2e-deposit-relayer',
          leaseTtlMs: 30_000,
          depositPollIntervalMs: 10_000,
          disableSubmission: false,
          allowUnprofitable: true,
          depositSubmission: {
            depositSubsidyManager: EthAddress.fromString(l1.depositSubsidyManager),
            minProfit: 0n,
            retryBackoffMs: 0,
            batchSize: 10,
          },
        };

        relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
          relayerError = err;
        });

        const recipient = accounts[1];
        const sharedSecretSalt = Fr.random();
        const recoveryAddress = EthAddress.fromString(l1Client.account.address);
        const expectedRecipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);
        const implementation = EthAddress.fromString(
          await getContract({
            address: l1.sipaFactory,
            abi: SIPAFactoryAbi,
            client: l1Client,
          }).read.depositSIPAImplementation(),
        );

        // A received deposit's intent is the recipient commitment alone, with no proofs; the SIPA address commits to
        // its keccak carried as two big-endian u128 limbs, and the opaque payload rides the broadcast for the sweep.
        const intentData = encodeDepositIntentData(bytesToHex(expectedRecipientCommitment.toBuffer()));
        const intentHash = keccak256(intentData);
        const intentHashBig = BigInt(intentHash);
        const { bytesLen, fields } = packIntentPayload(
          Buffer.from(encodeIntentPayload(intentData, '0x').slice(2), 'hex'),
        );

        await broadcaster.methods
          .broadcast_sipa(
            recipient,
            sharedSecretSalt,
            intentHashBig >> 128n,
            intentHashBig & ((1n << 128n) - 1n),
            implementation,
            recoveryAddress,
            EthAddress.fromString(l1.depositPool),
            EthAddress.fromString(l1.depositFeeStore),
            true, // Resweepable: the warm re-sweep below is the cheapest-path regime the gas constant prices.
            bytesLen,
            fields,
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

        expect(known.implementation.equals(implementation)).toBe(true);
        expect(known.intentHash.toString().toLowerCase()).toBe(intentHash);
        expect(known.recoveryAddress.equals(recoveryAddress)).toBe(true);
        expect(known.depositPool.equals(EthAddress.fromString(l1.depositPool))).toBe(true);
        expect(known.sipa.toString()).toMatch(/^0x[0-9a-fA-F]{40}$/);
        await expectNoContractCode(l1Client, known.sipa.toString());

        const token = getContract({ address: l1.token, abi: TestERC20Abi, client: l1Client });
        await waitForL1(l1Client, await token.write.transfer([known.sipa.toString(), DEPOSIT_AMOUNT]));

        // A sweep tx is recognized by its `to`: the deploy+sweep bundle targets Multicall3, a warm re-sweep the
        // SIPA. The relayer keeps no L1 tx state, so the sweep is found on chain: it is the tx behind a token
        // Transfer out of the SIPA.
        const findSweepReceipt = async (expectedTo: string) => {
          assertRelayerHealthy(relayerError);
          const matches = (receipt: { status: string; to: Address | null }) =>
            receipt.status === 'success' && receipt.to?.toLowerCase() === expectedTo.toLowerCase();
          const transfers = await l1Client.getLogs({
            address: l1.token,
            event: parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)'),
            args: { from: known.sipa.toString() },
            fromBlock: 0n,
          });
          for (const log of transfers) {
            const mined = await l1Client.getTransactionReceipt({ hash: log.transactionHash });
            if (matches(mined)) {
              return mined;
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
            (BigInt(CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS) * basefee * FEED_ANSWER * 10n ** TOKEN_DECIMALS) /
            (10n ** 18n * 10n ** BigInt(FEED_DECIMALS));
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

        // Second, warm sweep of the same SIPA.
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

        const poolContract = getContract({ address: l1.depositPool, abi: DepositGatewayAbi, client: l1Client });
        await waitForL1(l1Client, await token.write.approve([l1.depositPool, MAX_UINT256]));
        const directDeposit = async () => {
          const hash = await poolContract.write.relayedDeposit([
            l1.token,
            relayerAddress,
            DEPOSIT_AMOUNT,
            `0x${'d1'.padStart(64, '0')}`,
            l1.depositSubsidyManager,
            l1.depositFeeStore,
          ]);
          return await l1Client.waitForTransactionReceipt({ hash });
        };
        await directDeposit();
        const directReceipt = await directDeposit();
        const directMarginal = directReceipt.gasUsed - 21_000n;
        logger.info(
          `Direct deposit gasUsed=${directReceipt.gasUsed}, marginal=${directMarginal}, ` +
            `CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS=${CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS}`,
        );
        expect(directMarginal).toBeGreaterThanOrEqual(BigInt(CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS));
        expect(directMarginal).toBeLessThanOrEqual((BigInt(CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS) * 106n) / 100n);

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
});

async function writeRelayerDeploymentEnvManifest(
  deploymentEnvManifestPath: string,
  args: {
    portal: Address;
    rollupVersion: bigint;
    registry: Address;
    sipaFactory: Address;
    sipaBroadcaster: string;
  },
): Promise<void> {
  await writeFile(
    deploymentEnvManifestPath,
    JSON.stringify(
      {
        schemaVersion: '3',
        shared: {
          accountRegistry: args.registry,
          sipaFactory: args.sipaFactory,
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
              operationExecutor: '0x0000000000000000000000000000000000000001',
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
    /** The suite's ETH/USD feed, so the manager's subsidy math and the relayer's profit check agree. */
    priceFeed: EthAddress;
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
  // Deposit-relayer e2e: registration-by-deposit is not exercised, so no RegistrationController is deployed or
  // blessed.
  const { accountRegistry: registry, sipaFactory } = await deployAccountRegistryStack(
    l1Client,
    publicClient,
    verifier,
    l1Client.account.address,
  );
  const owner = EthAddress.fromString(l1Client.account.address);
  const exitPool = await deployPool(
    l1Client,
    EthAddress.fromString(args.aztec.rollup),
    EthAddress.fromString(token),
    owner,
  );
  const depositFeeStore = await deployDepositFeeStore(l1Client);
  const depositFeeStoreAddress = depositFeeStore.toString() as Address;
  const portal = await deployOxidePortal(l1Client, {
    owner,
    pool: exitPool,
    fpcFunder: EthAddress.random(),
    fpcFundingCut: 0n,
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
  const pool = new PoolContract(l1Client, exitPool);
  await pool.bindPortal(portal.address, { waitForReceipt: true });
  const depositGateway = await deployDepositGateway(l1Client, portal.address, EthAddress.fromString(registry), []);
  const depositGatewayAddress = depositGateway.toString() as Address;
  const depositSubsidyManager = (
    await deployDepositSubsidyManager(l1Client, owner, EthAddress.fromString(depositGatewayAddress), args.priceFeed)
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
      functionName: 'updateResolverOperator',
      args: [
        {
          publicKey: SECP256K1_G,
          l2Address: `0x${'11'.repeat(32)}`,
          url: RESOLVER_URL,
          // The record's `oxidePortal` names the deposit pool SIPAs sweep into; the broadcast below and the
          // relayer's scope check must agree on it.
          oxidePortal: depositGatewayAddress,
          depositFeeStore: depositFeeStoreAddress,
        },
      ],
    }),
  );

  return {
    token,
    verifier,
    registry,
    sipaFactory,
    depositPool: depositGatewayAddress,
    depositFeeStore: depositFeeStoreAddress,
    portal: portalAddress,
    resolverOperator: l1Client.account.address,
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
