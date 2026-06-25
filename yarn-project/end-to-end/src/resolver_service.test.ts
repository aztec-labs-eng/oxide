import { generateSchnorrAccounts } from '@aztec/accounts/testing';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { ContractDeployer } from '@aztec/aztec.js/deployment';
import { Fr } from '@aztec/aztec.js/fields';
import { getSponsoredFPCAddress } from '@aztec/end-to-end/fixtures/utils.js';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { retryUntil } from '@aztec/foundation/retry';
import { SponsoredFPCContract } from '@aztec/noir-contracts.js/SponsoredFPC';
import { type AztecNode, AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';

import { OxideTestERC20Abi, OxideTestERC20Bytecode, deployContract, predictDepositAddress } from '@oxide/l1-contracts';
import { PublisherContract } from '@oxide/noir-contracts.js/Publisher';
import { ResolverService, loadConfig } from '@oxide/resolver-service';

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
  USER_PRIVATE_KEY,
  deployResolverStack,
  registerResolverAndUser,
} from './test_utils/name_resolution.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const ERC20_ABI = parseAbi(['function mint(address to, uint256 amount)']);

const TIMEOUT = 600_000;

// Layout of the `publish_resolution` creation-args private log (mirrors publisher_contract): fields[0] is the unused
// note-tagging slot, fields[1] the tag, fields[2..] the payload (recipientHash, recovery, depositPool).
// TODO(benesjan): rename this once the terminology in Publisher is also updated.
const CREATION_ARGS_PUBLISHING_TAG = sha256ToField([Buffer.from('depositCreationArgs')]);
const CREATION_ARGS_TAG_INDEX = 1;
const CREATION_ARGS_PAYLOAD_OFFSET = 2;

/**
 * Discovers a published resolution log that is emitted by the publisher contract for relayers.
 *
 * TODO(benesjan): Publisher emits the log with `emit_private_log_vec_unsafe(0, [CREATION_ARGS_PUBLISHING_TAG, ...])`,
 * leaving the tag in fields[1] while the node indexes fields[0]. Move CREATION_ARGS_PUBLISHING_TAG into the tag
 * position (fields[0]) so this can use `node.getPrivateLogsByTags` instead of scanning every block.
 */
function findPublishedResolution(node: AztecNode, fromBlock: number) {
  let nextBlock = fromBlock + 1;
  return retryUntil(
    async () => {
      const tip = await node.getBlockNumber();
      for (; nextBlock <= tip; nextBlock++) {
        const block = await node.getBlock(BlockNumber(nextBlock));
        for (const effect of block?.body.txEffects ?? []) {
          const log = effect.privateLogs.find(l =>
            l.fields[CREATION_ARGS_TAG_INDEX].equals(CREATION_ARGS_PUBLISHING_TAG),
          );
          if (log) {
            return { txEffectThatContainedTheLog: effect, logFields: log.fields };
          }
        }
      }
      return undefined;
    },
    'resolution published to L2',
    120,
    1,
  );
}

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

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    if (!rpcUrl) {
      throw new Error('ANVIL_RPC_URL was not set by global setup');
    }
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
    userWallet = createWalletClient({ account: user, chain: foundry, transport: http(rpcUrl) });

    // Boot an in-process L2 sandbox (it reuses the global anvil via ETHEREUM_HOSTS) for the publish leg, deploy the
    // sponsored FPC the resolver pays with, and the Publisher the resolutions land on.
    rollupSetup = await RollupSetup.create({ setupOptions: { fundSponsoredFPC: true } });
    const ctx = rollupSetup.context;
    // `setup` only credits the canonical SponsoredFPC's fee-juice balance; the contract itself is never deployed.
    // Deploy it (salt 0, universal) from a funded account so it resolves on-chain and can sponsor the resolver's
    // publish l2 txs.
    const sponsoredFpc = await getSponsoredFPCAddress();
    await new ContractDeployer(SponsoredFPCContract.artifact, ctx.wallet)
      .deploy([], { salt: Fr.ZERO, universalDeploy: true })
      .send({ from: ctx.accounts[0], skipInitialization: true });
    const { contract: publisher } = await PublisherContract.deploy(ctx.wallet).send({ from: ctx.accounts[0] });

    // The resolver's ResolutionPublisher reaches the node over HTTP, so expose the in-process node on an ephemeral
    // port.
    const nodeRpcServer = createNamespacedSafeJsonRpcServer({ node: [ctx.aztecNode, AztecNodeApiSchema] });
    nodeServer = await startHttpRpcServer(nodeRpcServer, { host: '127.0.0.1', port: 0 });

    ({ depositPoolAddress, depositFeeStoreAddress, registryAddress } = await deployResolverStack({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
    }));

    // The deposit token a SIPA is funded with; the watcher scans its Transfer events.
    depositToken = await deployContract(deployerWallet, publicClient, OxideTestERC20Abi, OxideTestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);

    // The L2 account that signs publish txs is deployed sponsored on first publish, so any valid keypair works.
    const [publisherAccount] = await generateSchnorrAccounts(1);

    // Build the service config straight from env, then start the full service.
    const dataDir = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_REGISTRY_ADDRESS = registryAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = dataDir;
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    process.env.OXIDE_RESOLVER_DEPOSIT_TOKENS = depositToken;
    // anvil automines hence we lower the poll interval from 12s to 0.5s in order to speed up the test
    process.env.OXIDE_RESOLVER_POLL_INTERVAL_MS = '500';
    process.env.OXIDE_RESOLVER_AZTEC_NODE_URL = `http://127.0.0.1:${nodeServer.port}`;
    process.env.OXIDE_RESOLVER_PUBLISHER_ADDRESS = publisher.address.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = publisherAccount.secret.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = publisherAccount.salt.toString();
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
    'resolves a name, then publishes a resolution to L2 once the corresponding SIPA gets funded',
    async () => {
      const node = rollupSetup.context.aztecNode;

      // ccipRead defaults on: the OffchainLookup revert is auto-followed to our gateway, then resolveWithProof.
      const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
      const result = (await publicClient.readContract({
        address: registryAddress,
        abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
        functionName: 'resolve',
        args: [NAME, resolveData],
      })) as Hex;
      const [resolvedSipa] = decodeAbiParameters(parseAbiParameters('address'), result);

      // Fund the SIPA; the running watcher must observe the deposit and publish the resolution to L2 on its own. Scan
      // L2 blocks from here so the search starts at the tip the publish will land beyond.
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

      // A single resolution publishes once, so the creation-args tag match is unique.
      const { txEffectThatContainedTheLog, logFields } = await findPublishedResolution(node, fromBlock);

      // Recomputing the SIPA's deposit address from the published creation args must reproduce the resolved SIPA,
      // tying the L2 publish back to the CCIP resolution.
      const recipientHash = logFields[CREATION_ARGS_PAYLOAD_OFFSET].toString() as Hex;
      const recoveryAddress = EthAddress.fromField(logFields[CREATION_ARGS_PAYLOAD_OFFSET + 1]).toString() as Address;
      const predicted = await predictDepositAddress(
        publicClient,
        registryAddress,
        recipientHash,
        recoveryAddress,
        ROLLUP_VERSION,
        depositPoolAddress,
        depositFeeStoreAddress,
      );
      expect(predicted.toLowerCase()).toBe(resolvedSipa.toLowerCase());

      // The third creation arg is the deposit pool the SIPA settles into.
      expect(
        logFields[CREATION_ARGS_PAYLOAD_OFFSET + 2].equals(EthAddress.fromString(depositPoolAddress).toField()),
      ).toBe(true);

      // The recipient's SIPANote was inserted in the same tx.
      // TODO(benesjan): add a utility funciton on the Publisher contract that returns SIPANotes and check this
      // properly.
      expect(txEffectThatContainedTheLog.noteHashes.length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});
