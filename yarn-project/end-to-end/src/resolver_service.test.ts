import { generateSchnorrAccounts } from '@aztec/accounts/testing';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { Fr } from '@aztec/aztec.js/fields';
import { getSponsoredFPCAddress } from '@aztec/end-to-end/fixtures/utils.js';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { createLogger } from '@aztec/foundation/log';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';
import { TxHash } from '@aztec/stdlib/tx';

import { OxideTestERC20Abi, OxideTestERC20Bytecode, deployContract, predictDepositAddress } from '@oxide/l1-contracts';
import { PublisherContract } from '@oxide/noir-contracts.js/Publisher';
// TODO(benesjan): This test is weird in that it somewhat manually constructs these components. I would expect it to
// just import one complete resolver service thingy and interact with that. Classes like ResolutionPublisher should not
// be exposed out of the resolver service package.
import {
  PublishWorker,
  RateLimiter,
  ResolutionPublisher,
  type ResolverConfig,
  ResolverStore,
  SIPAState,
  SIPAWatcher,
  loadConfig,
  startGateway,
} from '@oxide/resolver-service';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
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
import { RollupSetup } from './test_utils/rollup_setup.js';

const ERC20_ABI = parseAbi(['function mint(address to, uint256 amount)']);

const TIMEOUT = 600_000;

// Layout of the `publish_resolution` creation-args private log (mirrors publisher_contract): fields[0] is the unused
// note-tagging slot, fields[1] the tag, fields[2..] the payload (recipientHash, recovery, depositPool,
// subsidyManager).
// TODO(benesjan): rename this once the terminology in Publisher is also updated.
const CREATION_ARGS_PUBLISHING_TAG = sha256ToField([Buffer.from('depositCreationArgs')]);
const CREATION_ARGS_TAG_INDEX = 1;
const CREATION_ARGS_PAYLOAD_OFFSET = 2;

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
  let rollupSetup: RollupSetup;
  let nodeServer: Awaited<ReturnType<typeof startHttpRpcServer>>;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    if (!rpcUrl) {
      throw new Error('ANVIL_RPC_URL was not set by global setup');
    }
    // cacheTime: 0 disables viem's block-number cache; the watcher reads the head back-to-back across polls and a
    // stale value makes its scan window miss the block the deposit landed in.
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), cacheTime: 0 });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });

    // Boot an in-process L2 sandbox (it reuses the global anvil via ETHEREUM_HOSTS) for the publish leg, deploy the
    // sponsored FPC the resolver pays with, and the Publisher the resolutions land on.
    rollupSetup = await RollupSetup.create({ setupOptions: { fundSponsoredFPC: true } });
    const ctx = rollupSetup.context;
    // `setup` only credits the canonical SponsoredFPC's fee-juice balance; the contract itself is never deployed. Deploy
    // it (salt 0, universal) from a funded account so it resolves on-chain and can sponsor the resolver's publish txs.
    const sponsoredFpc = await getSponsoredFPCAddress();
    await new ContractDeployer(SponsoredFPCContract.artifact, ctx.wallet)
      .deploy([], { salt: Fr.ZERO, universalDeploy: true })
      .send({ from: ctx.accounts[0], skipInitialization: true });
    const { contract: publisher } = await PublisherContract.deploy(ctx.wallet).send({ from: ctx.accounts[0] });

    // The resolver's ResolutionPublisher reaches the node over HTTP, so expose the in-process node on an ephemeral port.
    const nodeRpcServer = createNamespacedSafeJsonRpcServer({ node: [ctx.aztecNode, AztecNodeApiSchema] });
    nodeServer = await startHttpRpcServer(nodeRpcServer, { host: '127.0.0.1', port: 0 });

    ({ depositPoolAddress, registryAddress, subsidyManager } = await deployResolverStack({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
    }));

    // The L2 account that signs publish txs is deployed sponsored on first publish, so any valid keypair works.
    const [publisherAccount] = await generateSchnorrAccounts(1);

    // Build the service config straight from env, then start the gateway so we know its ephemeral port.
    const dataDir = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_REGISTRY_ADDRESS = registryAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = dataDir;
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    process.env.OXIDE_RESOLVER_AZTEC_NODE_URL = `http://127.0.0.1:${nodeServer.port}`;
    process.env.OXIDE_RESOLVER_PUBLISHER_ADDRESS = publisher.address.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = publisherAccount.secret.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = publisherAccount.salt.toString();
    process.env.OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS = sponsoredFpc.toString();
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
  }, TIMEOUT);

  afterAll(async () => {
    await gateway?.close();
    await store?.close();
    nodeServer?.close();
    await rollupSetup?.teardown();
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

  it(
    'publish worker publishes the funded resolution to L2',
    async () => {
      const node = rollupSetup.context.aztecNode;
      const [target] = await store.getFundedResolutions();
      expect(target).toBeDefined();

      const worker = new PublishWorker(store, new ResolutionPublisher(config.publisher), config.pollIntervalMs);
      await worker.pollOnce();

      const record = (await store.getResolution(target.sipa))!;
      expect(record.sipaState).toBe(SIPAState.PUBLISHED);
      expect(record.publishTxHash).toBeDefined();

      // Read the creation-args private log the contract emitted, the way an L2 relayer would.
      const indexed = await node.getTxEffect(TxHash.fromString(record.publishTxHash!));
      expect(indexed).toBeDefined();
      const effect = indexed!.data;

      const logs = effect.privateLogs.filter(l =>
        l.fields[CREATION_ARGS_TAG_INDEX].equals(CREATION_ARGS_PUBLISHING_TAG),
      );
      expect(logs).toHaveLength(1);
      const fields = logs[0].fields;

      // The contract derives the recipient hash from `message_secret == sharedSecret`, so it must equal the
      // gateway's stored `recipientHash`; the remaining fields carry the SIPA's L1 creation args.
      expect(fields[CREATION_ARGS_PAYLOAD_OFFSET].equals(Fr.fromString(record.recipientHash))).toBe(true);
      expect(
        fields[CREATION_ARGS_PAYLOAD_OFFSET + 1].equals(EthAddress.fromString(record.recoveryAddress).toField()),
      ).toBe(true);
      expect(fields[CREATION_ARGS_PAYLOAD_OFFSET + 2].equals(EthAddress.fromString(record.depositPool).toField())).toBe(
        true,
      );
      expect(
        fields[CREATION_ARGS_PAYLOAD_OFFSET + 3].equals(EthAddress.fromString(record.subsidyManager).toField()),
      ).toBe(true);

      // The recipient's SIPANote was inserted in the same tx.
      expect(effect.noteHashes.length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});
