import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { getLogger, getPrivateKeyFromIndex } from '@aztec/end-to-end/fixtures/utils.js';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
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

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Address, type Hex, getContract } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
/** Sepolia UniversalRouter, pinned in `FPCFunderTestnet`. The mock router is etched here. */
const UNIVERSAL_ROUTER = '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b' as Address;
/** The fpc-funding mode never touches the portal; the manifest just needs a syntactically valid address. */
const DUMMY_PORTAL = '0x0000000000000000000000000000000000000001' as Address;
const FUNDER_BALANCE = 200n * 10n ** 18n;

describe('e2e_fpc_funding', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'relays an FPCFunder call that swaps the accrued balance into fee juice and credits the beneficiary on L2',
    async () => {
      const { accounts, deployL1ContractsValues, aztecNode, wallet } = rollupSetup.context;
      const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);
      const relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
      // The FPC the funder tops up. A real account, so the claim credits an address that exists on L2; it never
      // sends a tx here, so its fee juice balance moves only by the claim.
      const beneficiary = accounts[1];

      // The funder's input token — the cut the portal skims in production. Owned here, so it is mintable.
      const inputToken = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Oxide E2E USD',
        'oUSD',
        l1Client.account.address,
      ]);
      const inputTokenContract = getContract({ address: inputToken, abi: TestERC20Abi, client: l1Client });

      // Etch the mock router at the funder's pinned route address: no mainnet liquidity exists on the sandbox L1,
      // so the swap leg is stubbed. The real route is covered by `test/fork/FPCFunderDAI.fork.t.sol`.
      const mockRouter = await deploy(l1Client, MockSwapRouterAbi, MockSwapRouterBytecode);
      const mockRouterCode = await l1Client.getCode({ address: mockRouter });
      await l1Client.request({
        method: 'anvil_setCode' as never,
        params: [UNIVERSAL_ROUTER, mockRouterCode] as never,
      });

      // Stock the router with the fee asset it pays out. The handler mints a fixed amount to anyone.
      const feeAsset = l1ContractAddresses.feeJuiceAddress.toString() as Address;
      const feeAssetHandler = getContract({
        address: l1ContractAddresses.feeAssetHandlerAddress!.toString() as Address,
        abi: FeeAssetHandlerAbi,
        client: l1Client,
      });
      await waitForL1(l1Client, await feeAssetHandler.write.mint([UNIVERSAL_ROUTER]));
      const swapOutput = await getContract({ address: feeAsset, abi: TestERC20Abi, client: l1Client }).read.balanceOf([
        UNIVERSAL_ROUTER,
      ]);
      expect(swapOutput).toBeGreaterThan(0n);

      // The funder resolves the fee asset and the fee juice portal from the live rollup through the registry.
      const funder = await deploy(l1Client, FPCFunderTestnetAbi, FPCFunderTestnetBytecode, [
        l1ContractAddresses.registryAddress.toString(),
        BigInt(rollupVersion),
        beneficiary.toString(),
        inputToken,
      ]);
      const funderContract = getContract({ address: funder, abi: IFPCFunderAbi, client: l1Client });
      expect((await funderContract.read.FEE_ASSET()).toLowerCase()).toBe(feeAsset.toLowerCase());
      expect((await funderContract.read.inputToken()).toLowerCase()).toBe(inputToken.toLowerCase());

      const executor = (await deployOperationExecutor(l1Client)).toString() as Address;
      await waitForL1(l1Client, await inputTokenContract.write.mint([funder, FUNDER_BALANCE]));

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-fpc-funding-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: DUMMY_PORTAL,
        l2Token: AztecAddress.ZERO.toString(),
        rollupVersion: BigInt(rollupVersion),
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
          operationExecutor: executor,
          fpcFunder: funder,
        });

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          version: 'local',
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['fpc-funding'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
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

        const funded = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const logs = await l1Client.getContractEvents({
              address: funder,
              abi: IFPCFunderAbi,
              eventName: 'Funded',
              fromBlock: 0n,
            });
            return logs.length === 1 ? logs[0].args : undefined;
          },
          'FPC funding call from the relayer',
          120,
          1,
        );
        const { feeAssetAmount, bounty, key, index } = funded;
        if (feeAssetAmount === undefined || bounty === undefined || key === undefined || index === undefined) {
          throw new Error('Funded event is missing args');
        }
        logger.info(`FPCFunder deposited ${feeAssetAmount} fee juice for ${beneficiary}, bounty ${bounty}`);

        // The whole swap output is bridged. The ramp that sizes the bounty is asserted exactly in
        // `test/periphery/FPCFunder.t.sol`; here it only has to be paid.
        expect(feeAssetAmount).toBe(swapOutput);
        expect(bounty).toBeGreaterThan(0n);
        // The executor forwards its whole payout-token balance, so the bounty lands on the relayer EOA.
        expect(await inputTokenContract.read.balanceOf([relayerAddress])).toBe(bounty);
        expect(await inputTokenContract.read.balanceOf([executor])).toBe(0n);
        // Nothing of the route sticks to the funder.
        expect(await inputTokenContract.read.balanceOf([funder])).toBe(0n);
        const feeAssetContract = getContract({ address: feeAsset, abi: TestERC20Abi, client: l1Client });
        expect(await feeAssetContract.read.balanceOf([funder])).toBe(0n);

        // L2 leg: claim the bridged fee juice for the beneficiary with the funder's constant public secret.
        const balanceBefore = await getFeeJuiceBalance(beneficiary, aztecNode);
        await rollupSetup.makeInboxMessageConsumable(Fr.fromHexString(key));
        const feeJuice = FeeJuiceContract.at(ProtocolContractAddress.FeeJuice, wallet);
        await feeJuice.methods
          .claim(beneficiary, feeAssetAmount, new Fr(PORTAL_CONSTANT_SECRET), new Fr(index))
          .send({ from: accounts[0] });

        expect(await getFeeJuiceBalance(beneficiary, aztecNode)).toBe(balanceBefore + feeAssetAmount);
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
  args: { rollupVersion: bigint; operationExecutor: Address; fpcFunder: Address },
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
              l2SipaBroadcaster: AztecAddress.ZERO.toString(),
              operationExecutor: args.operationExecutor,
              plainWithdrawalExecutor: args.operationExecutor,
              fpcFunder: args.fpcFunder,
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
