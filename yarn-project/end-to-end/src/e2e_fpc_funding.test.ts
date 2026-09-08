import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { FeeAssetHandlerAbi } from '@aztec/l1-artifacts/FeeAssetHandlerAbi';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';
import { FeeJuiceContract } from '@aztec/noir-contracts.js/FeeJuice';
import { ProtocolContractAddress } from '@aztec/protocol-contracts';

import {
  FPCFunderTestnetAbi,
  FPCFunderTestnetBytecode,
  IFPCFunderAbi,
  MockSwapRouterAbi,
  MockSwapRouterBytecode,
  deployOperationExecutor,
} from '@oxide/l1-contracts';
import { PORTAL_CONSTANT_SECRET } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Address, type GetContractReturnType, type Hex, getContract } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { deploy, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1.js';
import { writeRelayerDeploymentEnvManifest } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
/** Sepolia UniversalRouter, pinned in `FPCFunderTestnet`. The mock router is etched here. */
const UNIVERSAL_ROUTER = '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b' as Address;
/** The fpc-funding mode never touches the portal; the manifest just needs a syntactically valid address. */
const DUMMY_PORTAL = '0x0000000000000000000000000000000000000001' as Address;
const TOKEN_UNIT = 10n ** 18n;
const FUNDING_CAP = 500n * TOKEN_UNIT;

const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';

type TokenContract = GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
type FunderContract = GetContractReturnType<typeof IFPCFunderAbi, ExtendedViemWalletClient>;
type FeeAssetHandlerContract = GetContractReturnType<typeof FeeAssetHandlerAbi, ExtendedViemWalletClient>;

interface FundingDeposit {
  blockNumber: bigint;
  feeAssetAmount: bigint;
  bounty: bigint;
  key: Hex;
  index: bigint;
}

describe('e2e_fpc_funding', () => {
  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let beneficiary: AztecAddress;
  let inputToken: TokenContract;
  let feeAsset: TokenContract;
  let feeAssetHandler: FeeAssetHandlerContract;
  let funder: FunderContract;
  let executor: Address;
  let relayerAddress: Address;
  let swapOutput: bigint;
  let shutdownRelayer: AbortController;
  let relayerPromise: Promise<void> | undefined;
  let relayerError: unknown;
  let nodeHttpServer: AztecNodeRpcServer | undefined;
  let store: Awaited<ReturnType<typeof openSqliteStateStore>> | undefined;
  let temporaryDirectory: string | undefined;
  let previousRelayerPrivateKey: string | undefined;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    l1Client = rollupSetup.context.deployL1ContractsValues.l1Client;
    // This account receives the fee juice but never sends a transaction in these tests.
    beneficiary = rollupSetup.context.accounts[1];
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  beforeEach(async () => {
    shutdownRelayer = new AbortController();
    relayerPromise = undefined;
    relayerError = undefined;
    nodeHttpServer = undefined;
    store = undefined;
    temporaryDirectory = undefined;
    previousRelayerPrivateKey = process.env[RELAYER_PRIVATE_KEY_ENV_VAR];

    const { l1ContractAddresses, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
    const inputTokenAddress = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
      'Oxide E2E USD',
      'oUSD',
      l1Client.account.address,
    ]);
    inputToken = getContract({ address: inputTokenAddress, abi: TestERC20Abi, client: l1Client });

    // Stub the swap route. The mainnet fork tests cover the real pools.
    const mockRouter = await deploy(l1Client, MockSwapRouterAbi, MockSwapRouterBytecode);
    await l1Client.request({
      method: 'anvil_setCode' as never,
      params: [UNIVERSAL_ROUTER, await l1Client.getCode({ address: mockRouter })] as never,
    });
    feeAsset = getContract({
      address: l1ContractAddresses.feeJuiceAddress.toString(),
      abi: TestERC20Abi,
      client: l1Client,
    });
    feeAssetHandler = getContract({
      address: l1ContractAddresses.feeAssetHandlerAddress!.toString(),
      abi: FeeAssetHandlerAbi,
      client: l1Client,
    });
    await refillRouter();
    swapOutput = await feeAsset.read.balanceOf([UNIVERSAL_ROUTER]);
    expect(swapOutput).toBeGreaterThan(0n);

    const funderAddress = await deploy(l1Client, FPCFunderTestnetAbi, FPCFunderTestnetBytecode, [
      l1ContractAddresses.registryAddress.toString(),
      BigInt(rollupVersion),
      beneficiary.toString(),
      inputToken.address,
    ]);
    funder = getContract({ address: funderAddress, abi: IFPCFunderAbi, client: l1Client });
    expect((await funder.read.FEE_ASSET()).toLowerCase()).toBe(feeAsset.address.toLowerCase());
    expect((await funder.read.inputToken()).toLowerCase()).toBe(inputToken.address.toLowerCase());
    executor = (await deployOperationExecutor(l1Client)).toString();

    temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-fpc-funding-e2e-'));
    const statePath = path.join(temporaryDirectory, 'state.sqlite');
    const deploymentEnvManifestPath = path.join(temporaryDirectory, 'deployment-env-manifest.json');
    store = await openSqliteStateStore(statePath, {
      chainId: BigInt(l1Client.chain.id),
      portal: DUMMY_PORTAL,
      l2Token: AztecAddress.ZERO.toString(),
      rollupVersion: BigInt(rollupVersion),
    });
    nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
    const relayerPrivateKey = getL1PrivateKey(9);
    relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
    process.env[RELAYER_PRIVATE_KEY_ENV_VAR] = relayerPrivateKey;
    await writeRelayerDeploymentEnvManifest(deploymentEnvManifestPath, {
      portal: DUMMY_PORTAL,
      rollupVersion: BigInt(rollupVersion),
      operationExecutor: executor,
      fpcFunder: funder.address,
    });

    const relayerConfig: RunConfig = {
      deploymentEnvManifestUrl: deploymentEnvManifestPath,
      portal: EthAddress.fromString(DUMMY_PORTAL),
      readL1RpcUrl: getL1RpcUrl(rollupSetup),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      aztecNodeUrl: nodeHttpServer.url,
      modes: ['fpc-funding'],
      signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
      state: { backend: 'sqlite', sqlitePath: statePath },
      resolverScope: 'all',
      resolverAllowlist: [],
      workerId: 'e2e-fpc-funding-relayer',
      leaseTtlMs: 30_000,
      depositPollIntervalMs: 10_000,
      disableSubmission: false,
      // Profit policy is not this test's subject.
      allowUnprofitable: true,
      fpcFundingPollIntervalMs: 2_000,
    };
    relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
      relayerError = err;
    });
  });

  afterEach(async () => {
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
    await store?.close();
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it('relays a balance below the cap and credits the beneficiary on L2', async () => {
    await waitForL1(l1Client, await inputToken.write.mint([funder.address, 200n * TOKEN_UNIT]));

    const deposit = await waitForFunding(1);

    expect(await inputToken.read.balanceOf([funder.address])).toBe(0n);
    expect(deposit.feeAssetAmount).toBe(swapOutput);
    expect(deposit.bounty).toBeGreaterThan(0n);
    expect(deposit.bounty).toBeLessThanOrEqual(20n * TOKEN_UNIT);
    expect(await inputToken.read.balanceOf([relayerAddress])).toBe(deposit.bounty);
    expect(await inputToken.read.balanceOf([executor])).toBe(0n);
    expect(await feeAsset.read.balanceOf([funder.address])).toBe(0n);
    expect(await fundingEvents()).toHaveLength(1);
    expect(await funder.read.quoteBalanceAndBounty({ blockNumber: deposit.blockNumber })).toEqual([0n, 0n]);

    const balanceBefore = await getFeeJuiceBalance(beneficiary, rollupSetup.context.aztecNode);
    await rollupSetup.makeInboxMessageConsumable(Fr.fromHexString(deposit.key));
    await claimDeposit(deposit);
    expect(await getFeeJuiceBalance(beneficiary, rollupSetup.context.aztecNode)).toBe(
      balanceBefore + deposit.feeAssetAmount,
    );
  });

  it('funds 1,200 input tokens as 500, 500, and 200 across L1 blocks and claims all three deposits', async () => {
    await waitForL1(l1Client, await inputToken.write.mint([funder.address, 1200n * TOKEN_UNIT]));

    const first = await waitForFunding(1);
    expect(await inputToken.read.balanceOf([funder.address])).toBe(700n * TOKEN_UNIT);
    expect(first.feeAssetAmount).toBe(swapOutput);
    expect(first.bounty).toBeGreaterThan(0n);
    expect(first.bounty).toBeLessThanOrEqual(FUNDING_CAP / 10n);
    expect(await funder.read.quoteBalanceAndBounty({ blockNumber: first.blockNumber })).toEqual([0n, 0n]);

    await refillRouter();
    const second = await waitForFunding(2);
    expect(second.blockNumber).toBeGreaterThan(first.blockNumber);
    expect(await inputToken.read.balanceOf([funder.address])).toBe(200n * TOKEN_UNIT);
    expect(second.feeAssetAmount).toBe(swapOutput);
    expect(second.bounty).toBeGreaterThan(0n);
    expect(second.bounty).toBeLessThanOrEqual(FUNDING_CAP / 10n);
    expect(await funder.read.quoteBalanceAndBounty({ blockNumber: second.blockNumber })).toEqual([0n, 0n]);

    await refillRouter();
    const third = await waitForFunding(3);
    expect(third.blockNumber).toBeGreaterThan(second.blockNumber);
    expect(await inputToken.read.balanceOf([funder.address])).toBe(0n);
    expect(third.feeAssetAmount).toBe(swapOutput);
    expect(third.bounty).toBeGreaterThan(0n);
    expect(third.bounty).toBeLessThanOrEqual(20n * TOKEN_UNIT);
    expect(await funder.read.quoteBalanceAndBounty({ blockNumber: third.blockNumber })).toEqual([0n, 0n]);

    expect(await inputToken.read.balanceOf([relayerAddress])).toBe(first.bounty + second.bounty + third.bounty);
    expect(await inputToken.read.balanceOf([executor])).toBe(0n);
    expect(await feeAsset.read.balanceOf([funder.address])).toBe(0n);
    expect(await fundingEvents()).toHaveLength(3);

    await rollupSetup.makeInboxMessageConsumable(
      Fr.fromHexString(first.key),
      Fr.fromHexString(second.key),
      Fr.fromHexString(third.key),
    );
    const balanceBefore = await getFeeJuiceBalance(beneficiary, rollupSetup.context.aztecNode);
    await claimDeposit(first);
    expect(await getFeeJuiceBalance(beneficiary, rollupSetup.context.aztecNode)).toBe(
      balanceBefore + first.feeAssetAmount,
    );
    await claimDeposit(second);
    expect(await getFeeJuiceBalance(beneficiary, rollupSetup.context.aztecNode)).toBe(
      balanceBefore + first.feeAssetAmount + second.feeAssetAmount,
    );
    await claimDeposit(third);
    expect(await getFeeJuiceBalance(beneficiary, rollupSetup.context.aztecNode)).toBe(
      balanceBefore + first.feeAssetAmount + second.feeAssetAmount + third.feeAssetAmount,
    );
  });

  async function refillRouter(): Promise<void> {
    // The mock pays its whole fee-asset balance, so each funding call needs a refill.
    await waitForL1(l1Client, await feeAssetHandler.write.mint([UNIVERSAL_ROUTER]));
  }

  function fundingEvents() {
    return l1Client.getContractEvents({
      address: funder.address,
      abi: IFPCFunderAbi,
      eventName: 'Funded',
      fromBlock: 0n,
    });
  }

  async function waitForFunding(callNumber: number): Promise<FundingDeposit> {
    const event = await retryUntil(
      async () => {
        if (relayerError) {
          throw new Error('Relayer failed', { cause: relayerError });
        }
        return (await fundingEvents())[callNumber - 1];
      },
      `FPC funding call ${callNumber} from the relayer`,
      120,
      1,
    );
    const { feeAssetAmount, bounty, key, index } = event.args;
    if (feeAssetAmount === undefined || bounty === undefined || key === undefined || index === undefined) {
      throw new Error('Funded event is missing args');
    }
    return { blockNumber: event.blockNumber, feeAssetAmount, bounty, key, index };
  }

  async function claimDeposit(deposit: FundingDeposit): Promise<void> {
    const { wallet, accounts } = rollupSetup.context;
    const feeJuice = FeeJuiceContract.at(ProtocolContractAddress.FeeJuice, wallet);
    await feeJuice.methods
      .claim(beneficiary, deposit.feeAssetAmount, new Fr(PORTAL_CONSTANT_SECRET), new Fr(deposit.index))
      .send({ from: accounts[0] });
  }
});
