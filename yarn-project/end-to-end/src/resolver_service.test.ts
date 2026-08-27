import { getSchnorrAccountContractAddress } from '@aztec/accounts/schnorr';
import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { getPublicEvents } from '@aztec/aztec.js/events';
import { Fr } from '@aztec/aztec.js/fields';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';

import { TestERC20Abi, TestERC20Bytecode, deployContract, predictSIPA } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { extractSipaBroadcasts, sipaBroadcastEventSelector } from '@oxide/oxide-relayer/deposits/sipa_broadcast.js';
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
  keccak256,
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
  registerResolverOperatorAndUser,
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
  let sipaFactoryAddress: Address;
  let sipaResolverAddress: Address;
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

    // The resolver pays for every broadcast from its own L2 account, so that account needs fee juice before it can
    // send anything. On a real chain the deploy bridges it from L1; here genesis credits it directly, which needs its
    // address up front — hence the keys are derived (with the same `deriveSchnorrSigningKey` the service uses) before
    // the sandbox boots rather than after.
    const broadcasterSecret = Fr.random();
    const broadcasterSalt = Fr.random();
    const broadcasterSigningKey = deriveSchnorrSigningKey(broadcasterSecret);
    const broadcasterAccountAddress = await getSchnorrAccountContractAddress(
      broadcasterSigningKey,
      broadcasterSalt,
      broadcasterSecret,
    );

    // Boot an in-process L2 sandbox (it reuses the global anvil via ETHEREUM_HOSTS) for the broadcast leg and deploy
    // the SIPABroadcaster.
    rollupSetup = await RollupSetup.create({
      setupOptions: {
        additionallyFundedAccounts: [
          {
            secret: broadcasterSecret,
            signingKey: broadcasterSigningKey,
            salt: broadcasterSalt,
            address: broadcasterAccountAddress,
            type: 'schnorr',
          },
        ],
      },
    });
    const ctx = rollupSetup.context;
    const { contract: broadcaster } = await SIPABroadcasterContract.deploy(ctx.wallet).send({ from: ctx.accounts[0] });
    broadcasterAddress = broadcaster.address;

    // The resolver's SipaBroadcaster reaches the node over HTTP, so expose the in-process node on an ephemeral
    // port.
    const nodeRpcServer = createNamespacedSafeJsonRpcServer({ aztec: [ctx.aztecNode, AztecNodeApiSchema] });
    nodeServer = await startHttpRpcServer(nodeRpcServer, { host: '127.0.0.1', port: 0 });

    ({ depositPoolAddress, depositFeeStoreAddress, registryAddress, sipaFactoryAddress, sipaResolverAddress } =
      await deployResolverStack({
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

    // Deploy the broadcaster account the service will use, paid from the fee juice genesis credited it above.
    const account = await ctx.wallet.createSchnorrAccount(broadcasterSecret, broadcasterSalt, broadcasterSigningKey);
    expect(account.address).toEqual(broadcasterAccountAddress);
    const deployMethod = await account.getDeployMethod();
    await deployMethod.send({ from: NO_FROM });

    // Build the service config straight from env, then start the full service.
    const dataDir = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS = registryAddress;
    process.env.OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS = sipaFactoryAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = dataDir;
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    process.env.OXIDE_RESOLVER_DEPOSIT_TOKENS = depositToken;
    // anvil automines hence we lower the poll interval from 12s to 0.5s in order to speed up the test
    process.env.OXIDE_RESOLVER_POLL_INTERVAL_MS = '500';
    process.env.OXIDE_RESOLVER_AZTEC_NODE_URL = `http://127.0.0.1:${nodeServer.port}`;
    process.env.OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS = broadcaster.address.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = broadcasterSecret.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = broadcasterSalt.toString();
    // The gateway's rate limiter is fleet-wide, so it always needs its store — see the workflow's valkey service.
    process.env.OXIDE_RESOLVER_REDIS_URL = process.env.OXIDE_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    service = await ResolverService.create(loadConfig());

    await registerResolverOperatorAndUser({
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
        address: sipaResolverAddress,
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

      // A single SIPA is broadcast once. The `SIPABroadcast` log is only a signal; the intent rides the broadcast tx's
      // public call arguments, recovered the same way the relayer's syncer does.
      const selector = await sipaBroadcastEventSelector();
      const { broadcast, txHash } = await retryUntil(
        async () => {
          const head = await node.getBlockNumber();
          if (head <= fromBlock) {
            return undefined;
          }
          const { events } = await getPublicEvents(node, SIPABroadcasterContract.events.SIPABroadcast, {
            contractAddress: broadcasterAddress,
            fromBlock: BlockNumber(fromBlock),
            toBlock: BlockNumber(head + 1),
          });
          for (const event of events) {
            const eventTxHash = event.metadata.txHash;
            if (!eventTxHash) {
              continue;
            }
            const tx = await node.getTxByHash(eventTxHash);
            const [broadcast] = tx ? extractSipaBroadcasts(tx, selector) : [];
            if (broadcast) {
              return { broadcast, txHash: eventTxHash };
            }
          }
          return undefined;
        },
        'SIPA broadcast to L2',
        120,
        1,
      );

      // Recomputing the SIPA from the recovered broadcast fields must reproduce the resolved SIPA, tying the L2
      // broadcast back to the CCIP resolution. The relayer never decodes the intent; the SIPA commits to its keccak.
      const predicted = await predictSIPA(
        publicClient,
        sipaFactoryAddress,
        broadcast.implementation.toString(),
        keccak256(broadcast.intentData),
        broadcast.recoveryAddress.toString(),
        ROLLUP_VERSION,
        broadcast.depositPool.toString(),
        broadcast.depositFeeStore.toString(),
        broadcast.resweepable,
      );
      expect(predicted.toLowerCase()).toBe(resolvedSipa.toLowerCase());

      // The recipient's SIPANote was inserted in the broadcasting tx.
      const txEffect = await node.getTxEffect(txHash);
      expect(txEffect?.data.noteHashes.length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});
