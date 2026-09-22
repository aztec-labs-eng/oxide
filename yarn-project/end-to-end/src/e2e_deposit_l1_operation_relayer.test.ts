import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  AccountMetadataRegistryAbi,
  DepositSubsidyAbi,
  MockVerifierAbi,
  MockVerifierBytecode,
  SIPAAbi,
  buildSipaDeployAndSweepOperation,
  deployDepositSubsidy,
  deployNameRegistryStack,
  deployOperationExecutor,
  deployOxidePortal,
  deploySIPAImplementations,
  encodeDepositIntentData,
  predictSIPA,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastSipa } from '@oxide/oxide-client/broadcaster.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import {
  DEFAULT_FLASHBOTS_BLOCK_RANGE,
  type PendingL1Operation,
  type RunConfig,
  type SqliteStateStore,
  openSqliteStateStore,
  runRelayer,
} from '@oxide/oxide-relayer';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  createTestClient,
  getContract,
  http,
  keccak256,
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
import { FEED_ANSWER, FEED_DECIMALS } from './test_utils/price_feed_stub.js';
import {
  sdnFixtureUrl,
  startSdnFixtureServer,
  writeRelayerDeploymentEnvManifest,
} from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const MAX_UINT256 = (1n << 256n) - 1n;
const TOKEN_MINT_AMOUNT = 10n * 10n ** 18n;
const DEPOSIT_AMOUNT = 10n ** 18n;
/** The resolution index the deposit intent commits to. Any pair works here; these mirror the Solidity suites. */
const DEPOSIT_DAY = 20_000;
const DEPOSIT_NONCE = 424_242;
// SUBSIDY_MIN_PROFIT equals the store fee — the largest value the deposit subsidy's farming gate quotes for — so the
// profit and fee legs cancel and the subsidy is exactly the priced gas leg. The max cap and budget are generous
// so neither binds.
const SUBSIDY_MIN_PROFIT = 25n * 10n ** 16n;
const SUBSIDY_MAX = 100n * 10n ** 18n;
/**
 * Basefee the sweep is priced at. Anvil decays the basefee towards zero across this suite's near-empty blocks, and a
 * sweep mined down there draws a gas leg too small to read a subsidy figure back out of. One gwei is the regime the
 * model is written for, and it is low enough that the sender-funded fee still covers the sweep's shortfall over the
 * cheapest-path gas the quote is pinned to.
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
// The registry validates the operator's BN254 key pair (same scalar in both groups, via the pairing precompile).
// This test never resolves a name, so the record just needs a valid pair: scalar 1, i.e. the generators g1 and g2
// (G2 in EIP-197 imaginary-first order).
const BN254_G1 = { x: 1n, y: 2n };
const BN254_G2 = {
  xIm: 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2n,
  xRe: 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6edn,
  yIm: 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975bn,
  yRe: 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daan,
};

interface DeployedDepositL1 {
  token: Address;
  verifier: Address;
  nameRegistry: Address;
  accountMetadataRegistry: Address;
  sipaFactory: Address;
  depositSIPAImplementation: Address;
  portal: Address;
  resolverOperator: Address;
  depositSubsidy: Address;
  operationExecutor: Address;
}

/**
 * A deposit relayed as an L1 operation, end to end over the real relayer in its `l1-operations` mode: the SIPA is
 * broadcast the way the resolver broadcasts it (a `SIPANote` plus the deploy-and-sweep bundle with the operation
 * executor as the paid relayer), the relayer discovers it from the broadcast's public call arguments, screens it,
 * executes it through the executor, and is paid the fee plus the subsidy.
 */
describe('e2e_deposit_l1_operation_relayer', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
  const shutdownRelayer = new AbortController();
  const previousRelayerPrivateKey = process.env[RELAYER_PRIVATE_KEY_ENV_VAR];

  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let readL1RpcUrl: string;
  let l1: DeployedDepositL1;
  let broadcaster: BroadcasterContract;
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
    recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.fromString(l1Client.account.address));

    await deployMulticall3(l1Client, logger);
    await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);

    broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    l1 = await deployDepositL1(l1Client, {
      l1RpcUrl: readL1RpcUrl,
      broadcaster: broadcaster.address.toField(),
      priceFeed: rollupSetup.priceFeed,
      aztec: {
        registry: l1ContractAddresses.registryAddress.toString() as Address,
        rollupVersion,
      },
    });
    token = depositToken(l1Client, l1.token);
    implementation = EthAddress.fromString(l1.depositSIPAImplementation);

    dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-l1-op-e2e-'));
    const statePath = path.join(dir, 'state.sqlite');
    const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
    store = await openSqliteStateStore(statePath, {
      chainId: BigInt(l1Client.chain.id),
      portal: l1.portal,
      l2Token: AztecAddress.ZERO.toString(),
      rollupVersion,
      broadcaster: broadcaster.address.toString(),
    });

    nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
    sdnServer = await startSdnFixtureServer();
    process.env[RELAYER_PRIVATE_KEY_ENV_VAR] = relayerPrivateKey;
    await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
      portal: l1.portal,
      rollupVersion,
      nameRegistry: l1.nameRegistry,
      accountMetadataRegistry: l1.accountMetadataRegistry,
      sipaFactory: l1.sipaFactory,
      broadcaster: broadcaster.address.toString(),
      depositSubsidy: l1.depositSubsidy,
      operationExecutor: l1.operationExecutor,
    });

    const relayerConfig: RunConfig = {
      deploymentEnvManifestUrl: deploymentEnvManifestPath,
      portal: EthAddress.fromString(l1.portal),
      readL1RpcUrl,
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      aztecNodeUrl: nodeHttpServer.url,
      modes: ['l1-operations'],
      signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
      state: { backend: 'sqlite', sqlitePath: statePath },
      workerId: 'e2e-deposit-l1-operation-relayer',
      leaseTtlMs: 30_000,
      sdnUrl: sdnFixtureUrl(sdnServer),
      disableSubmission: false,
      // The deposit fee is a few base units against a real settlement cost; the subsidy is what the assertions
      // below read back, not the relayer's own floor.
      allowUnprofitable: true,
      l1OperationsPollIntervalMs: 2_000,
      l1OperationsSubmission: { retryBackoffMs: 0, maxRetries: 10 },
    };

    relayerPromise = runRelayer(relayerConfig, {
      shutdownSignal: shutdownRelayer.signal,
      // Real TeeSigner is needed only for withdrawals so we just pass in a mock.
      teeSigner: LocalTeeSigner.random({
        l1Portal: EthAddress.fromString(l1.portal),
        l1ChainId: BigInt(l1Client.chain.id),
        l2Portal: AztecAddress.ZERO,
        rollupVersion,
      }),
    }).catch(err => {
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
  const prepareSipa = async () => {
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);
    const intentData = encodeDepositIntentData(bytesToHex(recipientCommitment.toBuffer()), DEPOSIT_DAY, DEPOSIT_NONCE);
    const intentHash = keccak256(intentData);
    // Resweepable, as every CCIP resolution is.
    const sipa = await predictSIPA(
      l1PublicClient,
      l1.sipaFactory,
      implementation.toString() as Address,
      intentHash,
      recoveryCommitment.toString() as Hex,
      rollupVersion,
      true,
    );
    return { sharedSecretSalt, intentData, intentHash, sipa };
  };
  type PreparedSipa = Awaited<ReturnType<typeof prepareSipa>>;

  /** Fund a SIPA the way a sender does, with the basefee pinned back up to the regime the subsidy is priced in. */
  const fundSipa = async (sipa: Address) => {
    const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(readL1RpcUrl) });
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: SWEEP_BASE_FEE_WEI });
    await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
  };

  /** The operation the resolver would broadcast for `prepared`: deploy and sweep through the deposit subsidy. */
  const sweepOperation = (prepared: PreparedSipa): BroadcastL1Operation =>
    buildSipaDeployAndSweepOperation({
      sipa: prepared.sipa,
      sipaFactory: l1.sipaFactory,
      deployArgs: {
        implementation: implementation.toString() as Address,
        intentHash: prepared.intentHash,
        recoveryCommitment: recoveryCommitment.toString() as Hex,
        rollupVersion,
        resweepable: true,
      },
      sweepArgs: { token: l1.token, relayer: l1.operationExecutor, intentData: prepared.intentData, proofs: '0x' },
      depositSubsidy: l1.depositSubsidy,
      payoutToken: l1.token,
      condition: L1OperationCondition.immediate(),
    });

  /** Broadcasts the SIPA's note plus its first sweep, as the resolver does, and waits for the relayer to see it. */
  const broadcastNoteAndSweep = async (prepared: PreparedSipa): Promise<PendingL1Operation> => {
    const operation = sweepOperation(prepared);
    await broadcastSipa(
      broadcaster,
      { recipient, sharedSecretSalt: prepared.sharedSecretSalt, resweepable: true, intentHash: prepared.intentHash },
      operation,
    ).send({ from: recipient });
    return await waitForDiscovery(computeL1OperationId(operation));
  };

  const waitForDiscovery = (operationId: Hex): Promise<PendingL1Operation> =>
    retryUntil(
      async () => {
        assertRelayerHealthy(relayerError);
        return await store.getPendingL1Operation(operationId);
      },
      'L1 operation discovery from the SIPA broadcast',
      120,
      1,
    );

  /**
   * Waits for the relayer to settle the operation with `status`. The relayer discovers from the pending (unproven)
   * chain and can run the full discover -> quote -> execute loop before the sender's own receipt poll resolves, so
   * the row may already be past `pending` by the first check.
   */
  const waitForStatus = (operationId: Hex, status: PendingL1Operation['status']): Promise<PendingL1Operation> =>
    retryUntil(
      async () => {
        assertRelayerHealthy(relayerError);
        const current = await store.getPendingL1Operation(operationId);
        return current?.status === status ? current : undefined;
      },
      `L1 operation ${operationId} reaching status ${status}`,
      180,
      1,
    );

  /** The receipt of the executor transaction that swept `sipa`: the tx behind a token Transfer out of the SIPA. */
  const findSweepReceipt = async (sipa: Address) => {
    assertRelayerHealthy(relayerError);
    const transfers = await l1Client.getContractEvents({
      address: l1.token,
      abi: TestERC20Abi,
      eventName: 'Transfer',
      args: { from: sipa },
      fromBlock: 0n,
    });
    const receipts = await Promise.all(
      transfers.map(log => l1Client.getTransactionReceipt({ hash: log.transactionHash })),
    );
    return receipts.filter(receipt => receipt.status === 'success');
  };

  it(
    'sweeps a broadcast SIPA through the executor and pays the relayer the fee plus the subsidy',
    async () => {
      const prepared = await prepareSipa();
      await expectNoContractCode(l1Client, prepared.sipa);
      await fundSipa(prepared.sipa);

      const discovered = await broadcastNoteAndSweep(prepared);
      expect(discovered.target.toString().toLowerCase()).toBe(MULTI_CALL_3_ADDRESS.toLowerCase());
      expect(discovered.payoutToken.toString().toLowerCase()).toBe(l1.token.toLowerCase());
      await waitForStatus(discovered.operationId, 'executed');

      const [receipt] = await findSweepReceipt(prepared.sipa);
      expect(receipt).toBeDefined();
      // The relayer sent the executor, and the executor ran the Multicall3 bundle.
      expect(receipt.to?.toLowerCase()).toBe(l1.operationExecutor.toLowerCase());
      expect(receipt.from.toLowerCase()).toBe(relayerAddress.toLowerCase());
      await expectContractCode(l1Client, prepared.sipa);
      expect(await token.read.balanceOf([prepared.sipa])).toBe(0n);
      expect(await token.read.balanceOf([l1.operationExecutor])).toBe(0n);

      // The fee a sweep charges is its implementation's own immutable, and the same number the subsidy quotes
      // against — read it off the implementation the broadcast named.
      const depositFee = await getContract({
        address: l1.depositSIPAImplementation,
        abi: SIPAAbi,
        client: l1Client,
      }).read.DEPOSIT_FEE();
      /** What the transaction's gas is worth in the (USD-pegged) token, at the price the sweep was mined at. */
      const gasCostOf = (gasUsed: bigint, gasPrice: bigint): bigint =>
        (gasUsed * gasPrice * FEED_ANSWER * 10n ** TOKEN_DECIMALS) / (10n ** 18n * 10n ** BigInt(FEED_DECIMALS));
      /**
       * The invariant the whole model rests on: what the relayer takes home beyond its guaranteed profit can never
       * exceed what the transaction cost it. The relayer's outlay is `gasUsed * effectiveGasPrice` — the quote
       * prices gas a notch under that same price, and the executor's own overhead is on top of what the deposit subsidy
       * metered. `receipt.gasUsed` is net of refunds the quote hands back on top, so this stays the strict form.
       */
      const expectNotOverPaid = (subsidy: bigint, gasUsed: bigint, gasPrice: bigint) => {
        expect(subsidy + depositFee - SUBSIDY_MIN_PROFIT).toBeLessThanOrEqual(gasCostOf(gasUsed, gasPrice));
      };

      // The payout — the fee plus the subsidy — reached the relayer through the executor.
      const s1 = (await token.read.balanceOf([relayerAddress])) - depositFee;
      expect(s1).toBeGreaterThan(0n);
      expect(s1).toBeLessThanOrEqual(SUBSIDY_MAX);
      expectNotOverPaid(s1, receipt.gasUsed, receipt.effectiveGasPrice);
      expect(await token.read.balanceOf([l1.portal])).toBe(DEPOSIT_AMOUNT - depositFee);
      expect(await token.read.balanceOf([l1.depositSubsidy])).toBe(SUBSIDY_BUDGET - s1);

      await retryUntil(
        async () => {
          assertRelayerHealthy(relayerError);
          return (await store.listPendingL1Operations()).length === 0 ? true : undefined;
        },
        'pending L1 operation cleanup',
        120,
        1,
      );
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
    broadcaster: Fr;
    /** The suite's ETH/USD feed, so the deposit subsidy's math and the relayer's profit check agree. */
    priceFeed: EthAddress;
    aztec: {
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
  // Registration-by-deposit is not exercised, so no RegistrationController is deployed or blessed.
  const { nameRegistry, accountMetadataRegistry, sipaFactory } = await deployNameRegistryStack(
    l1Client,
    publicClient,
    l1Client.account.address,
  );
  const owner = EthAddress.fromString(l1Client.account.address);
  const portal = await deployOxidePortal(l1Client, {
    owner,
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

  await portal.initialize(args.broadcaster, { waitForReceipt: true });
  const portalAddress = portal.address.toString() as Address;
  // The portal reaches a SIPA as an implementation immutable, so deploying the implementations against it and
  // blessing them is what puts it in the sweep path.
  const { depositSIPAImplementation } = await deploySIPAImplementations(l1Client, publicClient, {
    sipaFactory,
    portal: portalAddress,
    nameRegistry,
  });
  const depositSubsidy = (
    await deployDepositSubsidy(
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
      address: depositSubsidy,
      abi: DepositSubsidyAbi,
      functionName: 'setDepositConfig',
      args: [SUBSIDY_MIN_PROFIT, SUBSIDY_MAX, SUBSIDY_MIN_PROFIT],
    }),
  );
  await waitForL1(l1Client, await tokenContract.write.mint([depositSubsidy, SUBSIDY_BUDGET]));
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: accountMetadataRegistry,
      abi: AccountMetadataRegistryAbi,
      functionName: 'setResolverOperator',
      args: [
        {
          publicKey: SECP256K1_G,
          bn254KeyG1: BN254_G1,
          bn254KeyG2: BN254_G2,
          l2Address: `0x${'11'.repeat(32)}`,
          url: RESOLVER_URL,
          // The entry's `oxidePortal` names the Portal SIPAs sweep into.
          oxidePortal: portalAddress,
        },
      ],
    }),
  );
  const operationExecutor = (await deployOperationExecutor(l1Client)).toString() as Address;

  return {
    token,
    verifier,
    nameRegistry,
    accountMetadataRegistry,
    sipaFactory,
    depositSIPAImplementation,
    portal: portalAddress,
    resolverOperator: l1Client.account.address,
    depositSubsidy,
    operationExecutor,
  };
}
