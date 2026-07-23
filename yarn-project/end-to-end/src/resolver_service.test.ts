import { generateSchnorrAccounts } from '@aztec/accounts/testing';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { getSponsoredFPCAddress } from '@aztec/end-to-end/fixtures/utils.js';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { retryUntil } from '@aztec/foundation/retry';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';

import {
  TestERC20Abi,
  TestERC20Bytecode,
  deployContract,
  predictSIPA,
  setChallengeHashRounds,
  updateResolverChallengeURL,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { fetchSipaBroadcastLogs } from '@oxide/oxide-relayer/deposits/sipa_broadcaster_log.js';
import { ResolverService, loadConfig } from '@oxide/resolver-service';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Address,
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
  USER_PRIVATE_KEY,
  deployResolverStack,
  registerResolverAndUser,
} from './test_utils/name_resolution.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const ERC20_ABI = parseAbi(['function mint(address to, uint256 amount)']);

const TIMEOUT = 600_000;

describe('resolver service e2e', () => {
  const rpcUrl = process.env.ANVIL_RPC_URL;
  const deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
  const user = privateKeyToAccount(USER_PRIVATE_KEY);
  const domainOwner = privateKeyToAccount(DOMAIN_OWNER_PRIVATE_KEY);

  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let userWallet: WalletClient;
  let registryAddress: Address;
  let depositPoolAddress: Address;
  let depositFeeStoreAddress: Address;
  let depositToken: Address;
  let service: ResolverService;
  let rollupSetup: RollupSetup;
  let nodeServer: Awaited<ReturnType<typeof startHttpRpcServer>>;
  let broadcasterAddress: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    if (!rpcUrl) {
      throw new Error('ANVIL_RPC_URL was not set by global setup');
    }
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
    userWallet = createWalletClient({ account: user, chain: foundry, transport: http(rpcUrl) });

    // Boot an in-process L2 sandbox (it reuses the global anvil via ETHEREUM_HOSTS) for the broadcast leg, deploy the
    // sponsored FPC the resolver pays with, and the SIPABroadcaster.
    rollupSetup = await RollupSetup.create({ setupOptions: { fundSponsoredFPC: true } });
    const ctx = rollupSetup.context;
    // `setup` only credits the canonical SponsoredFPC's fee-juice balance; the contract itself is never deployed.
    // Deploy it (salt 0, universal) from a funded account so it resolves on-chain and can sponsor the resolver's
    // broadcast l2 txs.
    const sponsoredFpc = await getSponsoredFPCAddress();
    await new ContractDeployer(SponsoredFPCContract.artifact, ctx.wallet)
      .deploy([], { salt: Fr.ZERO, universalDeploy: true })
      .send({ from: ctx.accounts[0], skipInitialization: true });
    const { contract: broadcaster } = await SIPABroadcasterContract.deploy(ctx.wallet).send({ from: ctx.accounts[0] });
    broadcasterAddress = broadcaster.address;

    // The resolver's SipaBroadcaster reaches the node over HTTP, so expose the in-process node on an ephemeral
    // port.
    const nodeRpcServer = createNamespacedSafeJsonRpcServer({ aztec: [ctx.aztecNode, AztecNodeApiSchema] });
    nodeServer = await startHttpRpcServer(nodeRpcServer, { host: '127.0.0.1', port: 0 });

    ({ depositPoolAddress, depositFeeStoreAddress, registryAddress } = await deployResolverStack({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
    }));

    // The deposit token a SIPA is funded with; the watcher scans its Transfer events.
    depositToken = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);

    // Deploy the broadcaster account the service will use
    const [broadcasterAccount] = await generateSchnorrAccounts(1);
    const account = await ctx.wallet.createSchnorrAccount(
      broadcasterAccount.secret,
      broadcasterAccount.salt,
      deriveSchnorrSigningKey(broadcasterAccount.secret),
    );
    const deployMethod = await account.getDeployMethod();
    await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: new SponsoredFeePaymentMethod(sponsoredFpc) } });

    // Build the service config straight from env, then start the full service.
    const dataDir = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS = registryAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = dataDir;
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    process.env.OXIDE_RESOLVER_DEPOSIT_TOKENS = depositToken;
    // anvil automines hence we lower the poll interval from 12s to 0.5s in order to speed up the test
    process.env.OXIDE_RESOLVER_POLL_INTERVAL_MS = '500';
    process.env.OXIDE_RESOLVER_AZTEC_NODE_URL = `http://127.0.0.1:${nodeServer.port}`;
    process.env.OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS = broadcaster.address.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = broadcasterAccount.secret.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = broadcasterAccount.salt.toString();
    process.env.OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS = sponsoredFpc.toString();
    service = await ResolverService.create(loadConfig());

    await registerResolverAndUser({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
      user,
      userWallet,
      registryAddress,
      depositPoolAddress,
      depositFeeStoreAddress,
      resolverUrl: `http://127.0.0.1:${service.gatewayPort}/{sender}/{data}.json`,
    });

    service.start();
  }, TIMEOUT);

  afterAll(async () => {
    await service?.stop();
    nodeServer?.close();
    await rollupSetup?.teardown();
  });

  it(
    'resolves a name, then broadcasts a SIPA to L2 once the corresponding SIPA gets funded',
    async () => {
      const node = rollupSetup.context.aztecNode;

      // ccipRead defaults on: the OffchainLookup revert is auto-followed to our gateway, then resolveWithProof.
      const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
      const result = await publicClient.readContract({
        address: registryAddress,
        abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
        functionName: 'resolve',
        args: [NAME, resolveData],
      });
      const [resolvedSipa] = decodeAbiParameters(parseAbiParameters('address'), result);

      // Fund the SIPA; the running watcher must observe the deposit and broadcast the SIPA to L2 on its own. Record
      // the current tip so the search ignores any broadcasts that landed before it.
      const fromBlock = await node.getBlockNumber();
      const mintHash = await deployerWallet.writeContract({
        address: depositToken,
        abi: ERC20_ABI,
        functionName: 'mint',
        args: [resolvedSipa, 1_000n],
        account: deployer,
        chain: foundry,
      });
      await publicClient.waitForTransactionReceipt({ hash: mintHash });

      // A single SIPA is broadcast once, so the broadcast tag match is unique.
      const [broadcast] = await retryUntil(
        async () => {
          const head = await node.getBlockNumber();
          const referenceBlock = (await node.getBlock(head))?.hash;
          if (head <= fromBlock || !referenceBlock) {
            return undefined;
          }
          const logs = await fetchSipaBroadcastLogs(node, {
            sipaBroadcaster: broadcasterAddress,
            fromBlock,
            toBlock: head,
            referenceBlock,
          });
          return logs.length > 0 ? logs : undefined;
        },
        'SIPA broadcast to L2',
        120,
        1,
      );

      // Recomputing the SIPA from the broadcast log's fields must reproduce the resolved SIPA, tying the L2 broadcast
      // back to the CCIP resolution.
      const predicted = await predictSIPA(
        publicClient,
        registryAddress,
        broadcast.recipientCommitment.toString(),
        broadcast.recoveryAddress.toString(),
        ROLLUP_VERSION,
        broadcast.depositPool.toString(),
        depositFeeStoreAddress,
      );
      expect(predicted.toLowerCase()).toBe(resolvedSipa.toLowerCase());

      // The recipient's SIPANote was inserted in the broadcasting tx.
      const txEffect = await node.getTxEffect(broadcast.txHash);
      expect(txEffect?.data.noteHashes.length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );

  it(
    'resolves through the two-step challenge flow when the resolver has a challenge URL',
    async () => {
      // The resolver record is owned by the deployer; the rounds knob is permissionless, so the user sets it.
      await updateResolverChallengeURL(
        deployerWallet,
        publicClient,
        registryAddress,
        `http://127.0.0.1:${service.gatewayPort}/challenge/{sender}/{data}.json`,
      );
      await setChallengeHashRounds(userWallet, publicClient, registryAddress, 1_000n);

      try {
        // viem auto-follows both OffchainLookup hops: challenge fetch → resolveWithChallenge (keccak burn) →
        // proof fetch → resolveWithProof.
        const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
        const result = await publicClient.readContract({
          address: registryAddress,
          abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
          functionName: 'resolve',
          args: [NAME, resolveData],
        });
        const [resolvedSipa] = decodeAbiParameters(parseAbiParameters('address'), result);
        expect(BigInt(resolvedSipa)).not.toBe(0n);
      } finally {
        await updateResolverChallengeURL(deployerWallet, publicClient, registryAddress, '');
      }
    },
    TIMEOUT,
  );
});
