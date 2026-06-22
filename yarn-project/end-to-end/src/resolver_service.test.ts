import { createLogger } from '@aztec/foundation/log';

import { OxideTestERC20Abi, OxideTestERC20Bytecode, deployContract, predictDepositAddress } from '@oxide/l1-contracts';
import {
  RateLimiter,
  type ResolverConfig,
  ResolverStore,
  SIPAWatcher,
  SIPAState,
  loadConfig,
  startGateway,
} from '@oxide/resolver-service';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  encodeFunctionData,
  http,
  parseAbi,
  parseAbiParameters,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  ADDR_RESOLVER_ABI,
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  DEPLOYER_PRIVATE_KEY,
  DOMAIN_OWNER_PRIVATE_KEY,
  NAME,
  NAME_HASH,
  ROLLUP_VERSION,
  SECONDS_PER_DAY,
  USER_IDENTIFIER,
  deployResolverStack,
  registerResolverAndUser,
} from './test_utils/name_resolution.js';

const ERC20_ABI = parseAbi(['function mint(address to, uint256 amount)']);

describe('resolver service e2e', () => {
  const rpcUrl = process.env.ANVIL_RPC_URL;
  const deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
  const domainOwner = privateKeyToAccount(DOMAIN_OWNER_PRIVATE_KEY);

  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let registryAddress: Address;
  let depositPoolAddress: Address;
  let subsidyManager: Address;
  let config: ResolverConfig;
  let store: ResolverStore;
  let gateway: Awaited<ReturnType<typeof startGateway>>;

  beforeAll(async () => {
    if (!rpcUrl) {
      throw new Error('ANVIL_RPC_URL was not set by global setup');
    }
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });

    ({ depositPoolAddress, registryAddress, subsidyManager } = await deployResolverStack({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
    }));

    // Build the service config straight from env, then start the gateway so we know its ephemeral port.
    const dataDir = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_REGISTRY_ADDRESS = registryAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = dataDir;
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    delete process.env.OXIDE_RESOLVER_AZTEC_NODE_URL;
    config = loadConfig();
    store = await ResolverStore.open(dataDir);
    gateway = await startGateway(config, store, new RateLimiter(config.requestsPerHour));

    await registerResolverAndUser({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
      registryAddress,
      depositPoolAddress,
      subsidyManager,
      resolverUrl: `http://127.0.0.1:${gateway.port}/{sender}/{data}.json`,
    });
  });

  afterAll(async () => {
    await gateway?.close();
    await store?.close();
  });

  it('viem CCIP read resolves the name to the SIPA via the live gateway', async () => {
    // ccipRead defaults on: the OffchainLookup revert is auto-followed to our gateway, then resolveWithProof.
    const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
    const result = (await publicClient.readContract({
      address: registryAddress,
      abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
      functionName: 'resolve',
      args: [NAME, resolveData],
    })) as Hex;
    const [resolvedSipa] = decodeAbiParameters(parseAbiParameters('address'), result);

    // The gateway persisted a record for exactly this SIPA.
    const record = await store.getResolution(resolvedSipa);
    expect(record).toBeDefined();
    expect(record!.sipa.toLowerCase()).toBe(resolvedSipa.toLowerCase());

    // Independently recompute the SIPA from the stored derivations — it must equal what the chain returned.
    const day = Number((await publicClient.getBlock()).timestamp / SECONDS_PER_DAY);
    const predicted = await predictDepositAddress(
      publicClient,
      registryAddress,
      record!.recipientHash,
      record!.recoveryAddress,
      ROLLUP_VERSION,
      depositPoolAddress,
      subsidyManager,
    );
    expect(resolvedSipa.toLowerCase()).toBe(predicted.toLowerCase());

    // The (user, day) nonce was bumped from 0 → 1 by this single resolution.
    expect(await store.nonces.getAsync(`${USER_IDENTIFIER}:${day}`)).toBe(1);
  });

  it('watcher flips a resolution to funded once its SIPA holds a deposit token', async () => {
    const unfunded = await store.getUnfundedSIPAs();
    expect(unfunded.length).toBeGreaterThan(0);
    const target = unfunded[0];

    const token = await deployContract(deployerWallet, publicClient, OxideTestERC20Abi, OxideTestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);

    const watcher = new SIPAWatcher({
      config: { ...config, depositTokens: [token] },
      store,
      publicClient,
      log: createLogger('test:watcher'),
      isFinalized: () => Promise.resolve(false),
    });

    // Seed the scan cursor at the current head so the next poll's window covers the mint Transfer.
    await watcher.pollOnce();

    const mintHash = await deployerWallet.writeContract({
      address: token,
      abi: ERC20_ABI,
      functionName: 'mint',
      args: [target, 1_000n],
      account: deployer,
      chain: foundry,
    });
    await publicClient.waitForTransactionReceipt({ hash: mintHash });

    await watcher.pollOnce();

    expect((await store.getResolution(target))!.sipaState).toBe(SIPAState.FUNDED);
  });
});
