import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  AccountMetadataRegistryAbi,
  DepositSubsidyManagerAbi,
  MockVerifierAbi,
  MockVerifierBytecode,
  PoolContract,
  SIPAAbi,
  deployDepositSubsidyManager,
  deployOxidePortal,
  deployPool,
  deploySIPAImplementations,
  encodeDepositIntentData,
  encodeIntentPayload,
  predictSIPA,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import {
  DEFAULT_FLASHBOTS_BLOCK_RANGE,
  type KnownSIPA,
  type RunConfig,
  type SqliteStateStore,
  openSqliteStateStore,
  runRelayer,
} from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  getContract,
  http,
  keccak256,
  parseAbiItem,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import {
  deploy,
  expectContractCode,
  expectNoContractCode,
  getL1PrivateKey,
  getL1RpcUrl,
  waitForL1,
} from './test_utils/l1.js';
import { deployNameRegistryStack } from './test_utils/name_registry_stack.js';
import { FEED_ANSWER, FEED_DECIMALS } from './test_utils/price_feed_stub.js';
import { writeRelayerDeploymentEnvManifest } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const MAX_UINT256 = (1n << 256n) - 1n;
const TOKEN_MINT_AMOUNT = 10n * 10n ** 18n;
const DEPOSIT_AMOUNT = 10n ** 18n;
// SUBSIDY_MIN_PROFIT equals the store fee — the largest value the manager's farming gate quotes for — so the
// profit and fee legs cancel and the subsidy is exactly the priced gas leg; the manager's `release` transfer then
// lands inside the measured warm sweep. The max cap and budget are generous so neither binds across the two sweeps.
const SUBSIDY_MIN_PROFIT = 25n * 10n ** 16n;
const SUBSIDY_MAX = 100n * 10n ** 18n;
/**
 * Basefee the sweeps are priced at. Anvil decays the basefee towards zero across this suite's near-empty blocks, and
 * a sweep mined down there draws a gas leg too small to read a modeled gas figure back out of. One gwei is the regime
 * the model is written for, and it is low enough that the sender-funded fee still covers a first sweep's shortfall
 * over the cheapest-path gas the quote is pinned to.
 */
const SWEEP_BASE_FEE_WEI = 10n ** 9n;
const SUBSIDY_BUDGET = 100n * 10n ** 18n;
const TOKEN_DECIMALS = 18n;
const RESOLVER_URL = 'http://resolver.local.invalid';
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
// The registry only accepts on-curve public keys. This test never resolves a name, so the operator entry just
// needs some valid point: the secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

const SDN_FIXTURE = readFileSync(new URL('../../watcher-lib/src/sanctions/fixtures/sdn.xml', import.meta.url));
const SDN_LISTED_ADDRESS: Address = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96';

interface DeployedDepositL1 {
  token: Address;
  verifier: Address;
  nameRegistry: Address;
  accountMetadataRegistry: Address;
  sipaFactory: Address;
  depositPool: Address;
  depositSIPAImplementation: Address;
  portal: Address;
  resolverOperator: Address;
  depositSubsidyManager: Address;
}

describe('e2e_deposit_relayer_submission', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
  const shutdownRelayer = new AbortController();
  const previousRelayerPrivateKey = process.env[RELAYER_PRIVATE_KEY_ENV_VAR];

  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let readL1RpcUrl: string;
  let l1: DeployedDepositL1;
  let broadcaster: SIPABroadcasterContract;
  let recipient: AztecAddress;
  let recoveryCommitment: Fr;
  let implementation: EthAddress;
  let rollupVersion: bigint;
  let l1PublicClient: PublicClient;
  let token: ReturnType<typeof depositToken>;
  let store: SqliteStateStore;
  let dir: string;
  let nodeHttpServer: AztecNodeRpcServer | undefined;
  let sdnServer: Server | undefined;
  let relayerPromise: Promise<void> | undefined;
  let relayerError: unknown;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    const { l1ContractAddresses } = deployL1ContractsValues;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    l1Client = deployL1ContractsValues.l1Client;
    readL1RpcUrl = getL1RpcUrl(rollupSetup);
    l1PublicClient = createPublicClient({ chain: foundry, transport: http(readL1RpcUrl), ccipRead: false });
    recipient = accounts[1];
    recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.random());

    await deployMulticall3(l1Client, logger);
    await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);

    broadcaster = (await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    l1 = await deployDepositL1(l1Client, {
      l1RpcUrl: readL1RpcUrl,
      sipaBroadcaster: broadcaster.address.toField(),
      priceFeed: rollupSetup.priceFeed,
      aztec: {
        rollup: l1ContractAddresses.rollupAddress.toString() as Address,
        registry: l1ContractAddresses.registryAddress.toString() as Address,
        rollupVersion,
      },
    });
    token = depositToken(l1Client, l1.token);
    implementation = EthAddress.fromString(l1.depositSIPAImplementation);

    dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-e2e-'));
    const statePath = path.join(dir, 'state.sqlite');
    const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
    store = await openSqliteStateStore(statePath, {
      chainId: BigInt(l1Client.chain.id),
      portal: l1.portal,
      l2Token: AztecAddress.ZERO.toString(),
      rollupVersion,
      registry: l1.nameRegistry,
      sipaBroadcaster: broadcaster.address.toString(),
    });

    nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
    sdnServer = createServer((_, res) => res.end(SDN_FIXTURE));
    await new Promise<void>(resolve => sdnServer!.listen(0, '127.0.0.1', resolve));
    const sdnPort = (sdnServer.address() as { port: number }).port;
    process.env[RELAYER_PRIVATE_KEY_ENV_VAR] = relayerPrivateKey;
    await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
      portal: l1.portal,
      pool: l1.depositPool,
      rollupVersion,
      nameRegistry: l1.nameRegistry,
      accountMetadataRegistry: l1.accountMetadataRegistry,
      sipaFactory: l1.sipaFactory,
      sipaBroadcaster: broadcaster.address.toString(),
      depositSubsidyManager: l1.depositSubsidyManager,
      operationExecutor: '0x0000000000000000000000000000000000000001',
    });

    const relayerConfig: RunConfig = {
      deploymentEnvManifestUrl: deploymentEnvManifestPath,
      portal: EthAddress.fromString(l1.portal),
      readL1RpcUrl,
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      aztecNodeUrl: nodeHttpServer.url,
      modes: ['deposits'],
      signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
      state: { backend: 'sqlite', sqlitePath: statePath },
      resolverScope: 'allowlist',
      resolverAllowlist: [EthAddress.fromString(l1.resolverOperator)],
      workerId: 'e2e-deposit-relayer',
      leaseTtlMs: 30_000,
      depositPollIntervalMs: 10_000,
      sdnUrl: `http://127.0.0.1:${sdnPort}/SDN.XML`,
      disableSubmission: false,
      allowUnprofitable: true,
      depositSubmission: {
        minProfit: 0n,
        retryBackoffMs: 0,
        batchSize: 10,
      },
    };

    relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
      relayerError = err;
    });
  }, TIMEOUT);

  afterAll(async () => {
    shutdownRelayer.abort();
    await relayerPromise;
    if (previousRelayerPrivateKey === undefined) {
      delete process.env[RELAYER_PRIVATE_KEY_ENV_VAR];
    } else {
      process.env[RELAYER_PRIVATE_KEY_ENV_VAR] = previousRelayerPrivateKey;
    }
    if (nodeHttpServer) {
      await stopAztecNodeRpcServer(nodeHttpServer);
    }
    sdnServer?.close();
    await store?.close();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
    await rollupSetup?.teardown();
  });

  /**
   * Derives the L1 address a SIPA will have from the parameters it will be broadcast with, so a test can fund it
   * first, the way a real sender does: the resolver only broadcasts a SIPA once it holds a deposit. A received
   * deposit's intent is the recipient commitment alone, with no proofs; the SIPA address commits to its keccak.
   */
  const prepareSipa = async (resweepable: boolean) => {
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);
    const intentData = encodeDepositIntentData(bytesToHex(recipientCommitment.toBuffer()));
    const intentHash = keccak256(intentData);
    const sipa = await predictSIPA(
      l1PublicClient,
      l1.sipaFactory,
      implementation.toString() as Address,
      intentHash,
      recoveryCommitment.toString() as Hex,
      rollupVersion,
      resweepable,
    );
    return { sharedSecretSalt, intentData, intentHash, sipa, resweepable };
  };

  /** Fund a SIPA the way a sender does, with the basefee pinned back up to the regime the subsidy is priced in. */
  const fundSipa = async (sipa: Address) => {
    const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(readL1RpcUrl) });
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: SWEEP_BASE_FEE_WEI });
    await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
  };

  const broadcastSipa = async (prepared: Awaited<ReturnType<typeof prepareSipa>>): Promise<KnownSIPA> => {
    // The intent hash rides the broadcast as two big-endian u128 limbs, and the opaque payload rides it for the
    // sweep.
    const intentHashBig = BigInt(prepared.intentHash);
    const { tier, bytesLen, fields } = packIntentPayload(
      Buffer.from(encodeIntentPayload(prepared.intentData, '0x').slice(2), 'hex'),
    );
    await broadcaster.methods[tier.method](
      recipient,
      prepared.sharedSecretSalt,
      intentHashBig >> 128n,
      intentHashBig & ((1n << 128n) - 1n),
      implementation,
      recoveryCommitment,
      EthAddress.fromString(l1.depositPool),
      prepared.resweepable,
      bytesLen,
      fields,
    ).send({ from: recipient });

    const known = await retryUntil(
      async () => {
        assertRelayerHealthy(relayerError);
        const sipas = await store.listKnownSIPAs();
        return sipas.find(sipa => sipa.intentHash.toString().toLowerCase() === prepared.intentHash.toLowerCase());
      },
      'SIPA discovery from SIPABroadcaster broadcast',
      120,
      1,
    );
    expect(known.sipa.toString().toLowerCase()).toBe(prepared.sipa.toLowerCase());
    return known;
  };

  // A sweep tx is recognized by its `to`: the deploy+sweep bundle targets Multicall3, a warm re-sweep the
  // SIPA. The relayer keeps no L1 tx state, so the sweep is found on chain: it is the tx behind a token
  // Transfer out of the SIPA.
  const findSweepReceipt = async (sipa: EthAddress, expectedTo: string) => {
    assertRelayerHealthy(relayerError);
    const matches = (receipt: { status: string; to: Address | null }) =>
      receipt.status === 'success' && receipt.to?.toLowerCase() === expectedTo.toLowerCase();
    const transfers = await l1Client.getLogs({
      address: l1.token,
      event: parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)'),
      args: { from: sipa.toString() },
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

  it(
    'discovers a SIPABroadcaster SIPA, sweeps it through Multicall3, then re-sweeps a warm top-up within the pinned gas band',
    async () => {
      // Resweepable: the warm re-sweep below is the cheapest-path regime, the one a farmer would operate in.
      const known = await broadcastSipa(await prepareSipa(true));
      expect(known.implementation.equals(implementation)).toBe(true);
      expect(known.recoveryCommitment.equals(Buffer32.fromField(recoveryCommitment))).toBe(true);
      expect(known.discoveryL1Block).toBeGreaterThan(0n);
      expect(known.depositPool.equals(EthAddress.fromString(l1.depositPool))).toBe(true);
      expect(known.sipa.toString()).toMatch(/^0x[0-9a-fA-F]{40}$/);
      await expectNoContractCode(l1Client, known.sipa.toString());

      await fundSipa(known.sipa.toString());
      const receipt = await retryUntil(
        () => findSweepReceipt(known.sipa, MULTI_CALL_3_ADDRESS),
        'SIPA sweep confirmation',
        120,
        1,
      );

      expect(receipt.status).toBe('success');
      expect(receipt.to?.toLowerCase()).toBe(MULTI_CALL_3_ADDRESS.toLowerCase());
      await expectContractCode(l1Client, known.sipa.toString());
      expect(await token.read.balanceOf([known.sipa.toString()])).toBe(0n);
      // The fee a sweep charges is its implementation's own immutable, and the same number the subsidy quotes
      // against — read it off the implementation the broadcast named.
      const depositFee = await getContract({
        address: l1.depositSIPAImplementation,
        abi: SIPAAbi,
        client: l1Client,
      }).read.DEPOSIT_FEE();
      // The subsidy is keyed on the sweep's intent and then clipped by the budget and the price feed, so it is read
      // back off the balances rather than predicted, and checked against the sweep's own receipt.
      /** What the transaction's gas is worth in the (USD-pegged) token, at the price the sweep was mined at. */
      const gasCostOf = (gasUsed: bigint, gasPrice: bigint): bigint =>
        (gasUsed * gasPrice * FEED_ANSWER * 10n ** TOKEN_DECIMALS) / (10n ** 18n * 10n ** BigInt(FEED_DECIMALS));
      /**
       * The invariant the whole model rests on: what the relayer takes home beyond its guaranteed profit can never
       * exceed what the transaction cost it. The relayer's outlay is `gasUsed * effectiveGasPrice` — the quote
       * prices gas a notch under that same price, and prices at most `MAX_PRIORITY_FEE_WEI` of the tip inside it.
       * `receipt.gasUsed` is net of refunds the quote hands back on top, so this stays the strict form.
       */
      const expectNotOverPaid = (subsidy: bigint, gasUsed: bigint, gasPrice: bigint) => {
        expect(subsidy + depositFee - SUBSIDY_MIN_PROFIT).toBeLessThanOrEqual(gasCostOf(gasUsed, gasPrice));
      };

      const s1 = (await token.read.balanceOf([relayerAddress])) - depositFee;
      expect(s1).toBeGreaterThan(0n);
      expect(s1).toBeLessThanOrEqual(SUBSIDY_MAX);
      expectNotOverPaid(s1, receipt.gasUsed, receipt.effectiveGasPrice);
      expect(await token.read.balanceOf([l1.portal])).toBe(DEPOSIT_AMOUNT - depositFee);
      expect(await token.read.balanceOf([l1.depositSubsidyManager])).toBe(SUBSIDY_BUDGET - s1);

      // Second, warm sweep of the same SIPA: the first sweep left the portal, relayer, and manager slots in the
      // nonzero steady state, so this re-sweep (through the manager, without the Multicall3 deploy leg) is the
      // cheapest regime there is — the one a farmer would operate in, and the one the invariant has to hold in.
      await fundSipa(known.sipa.toString());
      const receipt2 = await retryUntil(
        () => findSweepReceipt(known.sipa, l1.depositSubsidyManager),
        'warm SIPA re-sweep confirmation',
        120,
        1,
      );

      const s2 = (await token.read.balanceOf([relayerAddress])) - 2n * depositFee - s1;
      expect(s2).toBeGreaterThan(0n);
      expect(await token.read.balanceOf([known.sipa.toString()])).toBe(0n);
      expect(await token.read.balanceOf([l1.portal])).toBe(2n * (DEPOSIT_AMOUNT - depositFee));
      expect(await token.read.balanceOf([l1.depositSubsidyManager])).toBe(SUBSIDY_BUDGET - s1 - s2);

      const gasPrice2 = receipt2.effectiveGasPrice;
      logger.info(
        `Warm re-sweep gasUsed=${receipt2.gasUsed}, subsidy=${s2}, cost=${gasCostOf(receipt2.gasUsed, gasPrice2)}`,
      );
      expectNotOverPaid(s2, receipt2.gasUsed, gasPrice2);
      // Both sweeps are deposits, and the meter prices each on what it actually burnt. Undo each quote's own gas
      // price to recover the gas it was priced at: the warm re-sweep must come out materially cheaper than the cold
      // first one. That difference is the point of metering, and it is what closes the deposit farm — the cheapest
      // regime is paid the cheapest regime's cost, so repeating it earns nothing.
      //
      // The quote prices `min(tx.gasprice, block.basefee)`, which is the basefee for any transaction carrying a tip,
      // so the basefee of the block each sweep landed in is what undoes it.
      const basefeeOf = async (blockNumber: bigint) => (await l1Client.getBlock({ blockNumber })).baseFeePerGas ?? 0n;
      const modeledGasOf = (subsidy: bigint, gasPrice: bigint): bigint =>
        ((subsidy + depositFee - SUBSIDY_MIN_PROFIT) * 10n ** 18n * 10n ** BigInt(FEED_DECIMALS)) /
        (gasPrice * FEED_ANSWER * 10n ** TOKEN_DECIMALS);
      const modeled1 = modeledGasOf(s1, await basefeeOf(receipt.blockNumber));
      const modeled2 = modeledGasOf(s2, await basefeeOf(receipt2.blockNumber));
      logger.info(`Modeled gas: first sweep ${modeled1}, warm re-sweep ${modeled2}`);
      expect(modeled2).toBeLessThan(modeled1);
      // A warm re-sweep skips the cold SLOADs the first one paid for. A floor rather than an exact figure: the gap
      // moves with the Inbox frontier, but it is thousands of gas, never rounding.
      expect(modeled1 - modeled2).toBeGreaterThan(5_000n);

      await retryUntil(
        async () => {
          assertRelayerHealthy(relayerError);
          return (await store.listPendingSIPASweeps()).length === 0 ? true : undefined;
        },
        'pending SIPA sweep cleanup',
        120,
        1,
      );
    },
    TIMEOUT,
  );

  it(
    'never sweeps a SIPA funded by an OFAC-listed address',
    async () => {
      // Funded before it is broadcast, as a real deposit is: the screen must find a transfer that predates
      // discovery, and must keep finding it however long the sweep is deferred.
      const prepared = await prepareSipa(true);
      const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(readL1RpcUrl) });
      await anvil.impersonateAccount({ address: SDN_LISTED_ADDRESS });
      await anvil.setBalance({ address: SDN_LISTED_ADDRESS, value: 10n ** 18n });
      await waitForL1(l1Client, await token.write.mint([SDN_LISTED_ADDRESS, DEPOSIT_AMOUNT]));
      const listedWallet = createWalletClient({
        account: SDN_LISTED_ADDRESS,
        chain: foundry,
        transport: http(readL1RpcUrl),
      });
      await waitForL1(
        l1Client,
        await listedWallet.writeContract({
          address: l1.token,
          abi: TestERC20Abi,
          functionName: 'transfer',
          args: [prepared.sipa, DEPOSIT_AMOUNT],
        }),
      );

      const known = await broadcastSipa(prepared);

      await retryUntil(
        async () => {
          assertRelayerHealthy(relayerError);
          return (await store.listBlockedSIPAs()).some(sipa => sipa.equals(known.sipa)) ? true : undefined;
        },
        'SIPA blocked by sanctions screening',
        120,
        1,
      );

      await expectNoContractCode(l1Client, known.sipa.toString());
      expect(await token.read.balanceOf([known.sipa.toString()])).toBe(DEPOSIT_AMOUNT);
      expect(await store.listPendingSIPASweeps()).toEqual([]);
    },
    TIMEOUT,
  );
});

function depositToken(l1Client: ExtendedViemWalletClient, address: Address) {
  return getContract({ address, abi: TestERC20Abi, client: l1Client });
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
  const { nameRegistry, accountMetadataRegistry, sipaFactory } = await deployNameRegistryStack(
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
    EthAddress.fromString(nameRegistry),
  );
  const depositPoolAddress = depositPool.toString() as Address;
  // The pool reaches a SIPA as an implementation immutable, so deploying the implementations against it and
  // blessing them is what puts it in the sweep path.
  const { depositSIPAImplementation } = await deploySIPAImplementations(l1Client, publicClient, {
    sipaFactory,
    depositPool: depositPoolAddress,
  });
  const portal = await deployOxidePortal(l1Client, {
    owner,
    pool: depositPool,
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
  const pool = new PoolContract(l1Client, depositPool);
  await pool.registerPortal(portal.address, { waitForReceipt: true });
  const depositSubsidyManager = (
    await deployDepositSubsidyManager(
      l1Client,
      owner,
      EthAddress.fromString(portalAddress),
      args.priceFeed,
      EthAddress.fromString(sipaFactory),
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
      address: accountMetadataRegistry,
      abi: AccountMetadataRegistryAbi,
      functionName: 'setResolverOperator',
      args: [
        {
          publicKey: SECP256K1_G,
          l2Address: `0x${'11'.repeat(32)}`,
          url: RESOLVER_URL,
          // The entry's `oxidePortal` names the deposit pool SIPAs sweep into; the broadcast below and the
          // relayer's scope check must agree on it.
          oxidePortal: depositPoolAddress,
        },
      ],
    }),
  );

  return {
    token,
    verifier,
    nameRegistry,
    accountMetadataRegistry,
    sipaFactory,
    depositPool: depositPoolAddress,
    depositSIPAImplementation,
    portal: portalAddress,
    resolverOperator: l1Client.account.address,
    depositSubsidyManager,
  };
}
