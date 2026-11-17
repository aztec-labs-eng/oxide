import { getSchnorrAccountContractAddress } from '@aztec-labs/accounts/schnorr';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { getPublicEvents } from '@aztec-labs/aztec.js/events';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { retryUntil } from '@aztec-labs/foundation/retry';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import {
  ISIPAFactoryAbi,
  MULTICALL3_ADDRESS,
  MockPortalAbi,
  OperationExecutorAbi,
  OperationExecutorBytecode,
  SIPAAbi,
  TestERC20Abi,
  TestERC20Bytecode,
  deployContract,
  predictSIPA,
  readResolverOperator,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { fetchSipaEvents } from '@oxide/oxide-client/sipa_events.js';
import { publishAndLockOxideToken } from '@oxide/oxide-client/token.js';
import {
  type BroadcastL1Operation,
  extractL1Operations,
  l1OperationEventSelector,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { ResolverService, loadConfig } from '@oxide/resolver-service';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  bytesToHex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeAbiParameters,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  multicall3Abi,
  parseAbi,
  parseAbiParameters,
  size,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { TX_AMOUNT_CAP } from './test_utils/portal/portal_factory.js';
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
} from './test_utils/resolver/name_resolution.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const ERC20_ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

const MULTICHAIN_ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node, uint256 coinType) view returns (bytes)']);

const TIMEOUT = 600_000;
const POLL_INTERVAL_MS = 500;

const SDN_FIXTURE = readFileSync(new URL('../../watcher-lib/src/sanctions/fixtures/sdn.xml', import.meta.url));
const SDN_LISTED_ADDRESS: Address = '0x098B716B8Aaf21512996dC57EB0615e2383E2f96';

describe('resolver service e2e', () => {
  const deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
  const user = privateKeyToAccount(USER_PRIVATE_KEY);
  const domainOwner = privateKeyToAccount(DOMAIN_OWNER_PRIVATE_KEY);

  let rpcUrl: string;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let nameRegistryAddress: Address;
  let accountMetadataRegistryAddress: Address;
  let depositSIPAFactoryAddress: Address;
  let sipaResolverAddress: Address;
  let portalAddress: Address;
  let forwardingTableAddress: Address;
  let depositToken: Address;
  let operationExecutor: Address;
  let service: ResolverService;
  let rollupSetup: RollupSetup;
  let nodeServer: AztecNodeRpcServer;
  let sdnServer: Server;
  let broadcasterAddress: AztecAddress;
  let resolverL2Address: AztecAddress;
  let recipient: AztecAddress;
  let l2TokenAddress: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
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
    resolverL2Address = broadcasterAccountAddress;

    // Boot an in-process L2 sandbox for the broadcast leg and deploy the Broadcaster. The resolver stack and the
    // deposit token below go on the sandbox's anvil, so the service watches the same L1 that the broadcast operations
    // execute on.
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
    rpcUrl = ctx.aztecNodeConfig.l1RpcUrls[0];
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
    const { contract: broadcaster } = await BroadcasterContract.deploy(ctx.wallet).send({ from: ctx.accounts[0] });
    broadcasterAddress = broadcaster.address;

    // The resolver's SipaBroadcaster reaches the node over HTTP, so expose the in-process node on an ephemeral
    // port.
    nodeServer = await startAztecNodeRpcServer(rollupSetup);

    // The deposit token a SIPA is funded with; the watcher scans its Transfer events. The portal holds it, so the
    // forwarding table can list it.
    depositToken = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);
    ({
      portalAddress,
      forwardingTableAddress,
      nameRegistryAddress,
      accountMetadataRegistryAddress,
      depositSIPAFactoryAddress,
      sipaResolverAddress,
    } = await deployResolverStack({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
      underlying: depositToken,
    }));

    // The resolver emits the private SIPA event from the portal's L2 token in the sweep broadcast transaction.
    const l2Token = await publishAndLockOxideToken(
      ctx.wallet,
      {
        portal: EthAddress.fromString(portalAddress),
        teeRegistry: EthAddress.ZERO,
        name: 'Oxide Test',
        symbol: 'OXT',
        decimals: 18,
        maxNoteAmount: TX_AMOUNT_CAP,
      },
      ctx.accounts[0],
    );
    l2TokenAddress = l2Token.address;
    // A real account in this test's PXE, so the test can read what the resolver sends to it.
    recipient = ctx.accounts[0];
    const setL2TokenHash = await deployerWallet.writeContract({
      account: deployer,
      chain: foundry,
      address: portalAddress,
      abi: MockPortalAbi,
      functionName: 'setL2Token',
      args: [l2Token.address.toString() as Hex],
    });
    await publicClient.waitForTransactionReceipt({ hash: setL2TokenHash });

    // The executor the broadcast sweeps name as their paid relayer. Nothing executes here; the broadcast is the
    // subject.
    operationExecutor = await deployContract(
      deployerWallet,
      publicClient,
      OperationExecutorAbi,
      OperationExecutorBytecode,
      [],
    );

    // Deploy the broadcaster account the service will use, paid from the fee juice genesis credited it above. Deploy
    // it from its own wallet: a PXE reads the tags of its own accounts, so the recipient PXE must not hold it.
    const resolverWallet = await EmbeddedWallet.create(ctx.aztecNode, {
      ephemeral: true,
      pxe: { proverEnabled: false },
    });
    const account = await resolverWallet.createSchnorrAccount(
      broadcasterSecret,
      broadcasterSalt,
      broadcasterSigningKey,
    );
    expect(account.address).toEqual(broadcasterAccountAddress);
    const deployMethod = await account.getDeployMethod();
    await deployMethod.send({ from: NO_FROM });

    sdnServer = createServer((_, res) => res.end(SDN_FIXTURE));
    await new Promise<void>(resolve => sdnServer.listen(0, '127.0.0.1', resolve));
    const sdnPort = (sdnServer.address() as { port: number }).port;

    // Build the service config straight from env, then start the full service.
    const dataDir = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS = nameRegistryAddress;
    process.env.OXIDE_RESOLVER_DEPOSIT_SIPA_FACTORY_ADDRESS = depositSIPAFactoryAddress;
    process.env.OXIDE_RESOLVER_ADDRESS = sipaResolverAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = dataDir;
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    process.env.OXIDE_RESOLVER_DEPOSIT_TOKENS = depositToken;
    // anvil automines hence we lower the poll interval from 12s to 0.5s in order to speed up the test
    process.env.OXIDE_RESOLVER_POLL_INTERVAL_MS = String(POLL_INTERVAL_MS);
    process.env.OXIDE_RESOLVER_SDN_URL = `http://127.0.0.1:${sdnPort}/SDN.XML`;
    process.env.OXIDE_RESOLVER_AZTEC_NODE_URL = nodeServer.url;
    process.env.OXIDE_RESOLVER_BROADCASTER_ADDRESS = broadcaster.address.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = broadcasterSecret.toString();
    process.env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = broadcasterSalt.toString();
    process.env.OXIDE_RESOLVER_OPERATION_EXECUTOR = operationExecutor;
    // No deposit subsidy: the mock portal has none, so the broadcast sweeps the SIPA directly.
    delete process.env.OXIDE_RESOLVER_DEPOSIT_SUBSIDIES;
    // The gateway's rate limiter is fleet-wide, so it always needs its store — see the workflow's valkey service.
    process.env.OXIDE_RESOLVER_REDIS_URL = process.env.OXIDE_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    service = await ResolverService.create(loadConfig());

    await registerResolverOperatorAndUser({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
      user,
      nameRegistryAddress,
      accountMetadataRegistryAddress,
      forwardingTableAddress,
      resolverUrl: `http://127.0.0.1:${service.gatewayPort}/{sender}/{data}.json`,
      resolverL2Address,
      userL2Address: recipient,
    });

    await service.start();
  }, TIMEOUT);

  afterAll(async () => {
    await service?.stop();
    if (nodeServer) {
      await stopAztecNodeRpcServer(nodeServer);
    }
    sdnServer?.close();
    await rollupSetup?.teardown();
  });

  // ccipRead defaults on: the OffchainLookup revert is auto-followed to our gateway, then resolveWithProof.
  const resolveSipa = async (): Promise<Address> => {
    const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
    const result = await publicClient.readContract({
      address: sipaResolverAddress,
      abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
      functionName: 'resolve',
      args: [NAME, resolveData],
    });
    const [sipa] = decodeAbiParameters(parseAbiParameters('address'), result);
    return sipa;
  };

  /** Resolves ENSIP-9 `addr(node, coinType)` and decodes the result as viem's `getEnsAddress` does. */
  const resolveMultichainAddr = async (coinType: bigint): Promise<Hex> => {
    const args = [NAME_HASH, coinType] as const;
    const resolveData = encodeFunctionData({ abi: MULTICHAIN_ADDR_RESOLVER_ABI, functionName: 'addr', args });
    const result = await publicClient.readContract({
      address: sipaResolverAddress,
      abi: parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']),
      functionName: 'resolve',
      args: [NAME, resolveData],
    });
    return decodeFunctionResult({ abi: MULTICHAIN_ADDR_RESOLVER_ABI, functionName: 'addr', args, data: result });
  };

  const mint = async (to: Address) => {
    const hash = await deployerWallet.writeContract({
      address: depositToken,
      abi: ERC20_ABI,
      functionName: 'mint',
      args: [to, 1_000n],
      account: deployer,
      chain: foundry,
    });
    await publicClient.waitForTransactionReceipt({ hash });
  };

  /**
   * The L1 operations broadcast on L2 since `fromBlock`, recovered from each broadcast tx's public call arguments
   * the way a relayer recovers them, with the tx hash they rode in.
   */
  const operationsSince = async (fromBlock: number) => {
    const node = rollupSetup.context.aztecNode;
    const head = await node.getBlockNumber();
    const found: { operation: BroadcastL1Operation; txHash: TxHash }[] = [];
    if (head <= fromBlock) {
      return found;
    }
    const selector = await l1OperationEventSelector();
    const { events } = await getPublicEvents(node, BroadcasterContract.events.L1Operation, {
      contractAddress: broadcasterAddress,
      fromBlock: BlockNumber(fromBlock + 1),
      toBlock: BlockNumber(head + 1),
    });
    for (const event of events) {
      const txHash = event.metadata.txHash;
      if (!txHash) {
        continue;
      }
      const tx = await node.getTxByHash(txHash);
      for (const operation of tx ? extractL1Operations(tx, selector, broadcasterAddress) : []) {
        found.push({ operation, txHash });
      }
    }
    return found;
  };

  /**
   * The SIPA a broadcast operation sweeps, and the deploy it commits to. An unfunded SIPA has no code, so the
   * resolver broadcasts the deploy-and-sweep bundle: Multicall3 `aggregate3([deploySIPA, sweep])`, the sweep aimed
   * at the SIPA itself because no deposit subsidy is configured here.
   */
  const decodeSweep = async (operation: BroadcastL1Operation) => {
    expect(operation.target.toString().toLowerCase()).toBe(MULTICALL3_ADDRESS.toLowerCase());
    expect(operation.payoutToken.toString().toLowerCase()).toBe(depositToken.toLowerCase());
    const bundle = decodeFunctionData({ abi: multicall3Abi, data: `0x${operation.calldata.toString('hex')}` });
    if (bundle.functionName !== 'aggregate3') {
      throw new Error(`expected aggregate3, got ${bundle.functionName}`);
    }
    const [deploy, sweep] = bundle.args[0];
    expect(deploy.target.toLowerCase()).toBe(depositSIPAFactoryAddress.toLowerCase());
    const deployArgs = decodeFunctionData({ abi: ISIPAFactoryAbi, data: deploy.callData });
    expect(deployArgs.functionName).toBe('deploySIPA');
    const [intentHash, recoveryCommitment, rollupVersion, resweepable, forwardingTable] = deployArgs.args as readonly [
      Hex,
      Hex,
      bigint,
      boolean,
      Address,
    ];
    expect(rollupVersion).toBe(ROLLUP_VERSION);
    expect(resweepable).toBe(true);
    expect(forwardingTable.toLowerCase()).toBe(forwardingTableAddress.toLowerCase());
    const sweepArgs = decodeFunctionData({ abi: SIPAAbi, data: sweep.callData });
    expect(sweepArgs.functionName).toBe('sweep');
    const [token, relayer] = sweepArgs.args as readonly [Address, Address, Hex, Hex];
    expect(token.toLowerCase()).toBe(depositToken.toLowerCase());
    expect(relayer.toLowerCase()).toBe(operationExecutor.toLowerCase());
    // The SIPA the deploy commits to is the one the sweep targets, and the one the name resolved to.
    const predicted = await predictSIPA(publicClient, depositSIPAFactoryAddress, {
      intentHash,
      recoveryCommitment,
      rollupVersion,
      resweepable,
      forwardingTable,
    });
    expect(sweep.target.toLowerCase()).toBe(predicted.toLowerCase());
    return predicted.toLowerCase();
  };

  /** The SIPAs broadcast on L2 since `fromBlock`. */
  const broadcastSipasSince = async (fromBlock: number): Promise<string[]> => {
    const sipas: string[] = [];
    for (const { operation } of await operationsSince(fromBlock)) {
      sipas.push(await decodeSweep(operation));
    }
    return sipas;
  };

  it(
    'resolves a name, then broadcasts the SIPA to L2 as an L1 operation once it gets funded',
    async () => {
      const node = rollupSetup.context.aztecNode;
      const resolvedSipa = await resolveSipa();

      // Fund the SIPA; the running watcher must observe the deposit and broadcast the SIPA to L2 on its own. Record
      // the current tip so the search ignores any broadcasts that landed before it.
      const fromBlock = await node.getBlockNumber();
      await mint(resolvedSipa);

      // A single SIPA is broadcast once. The `L1Operation` log is only a signal; the operation rides the broadcast
      // tx's public call arguments, recovered the same way a relayer's syncer does.
      const { operation, txHash } = await retryUntil(
        async () => (await operationsSince(fromBlock))[0],
        'SIPA broadcast to L2',
        120,
        1,
      );

      // The deploy the bundle commits to must reproduce the resolved SIPA, tying the L2 broadcast back to the CCIP
      // resolution. A relayer never decodes the bundle; the SIPA commits to the intent's keccak.
      expect(await decodeSweep(operation)).toBe(resolvedSipa.toLowerCase());

      // The event is tagged from the resolver and recipient address keys, not by a handshake that names the
      // recipient. So the recipient finds it only after it registers the resolver from the operator record.
      const { wallet } = rollupSetup.context;
      const operator = await readResolverOperator(publicClient, accountMetadataRegistryAddress, deployer.address);
      expect(await fetchSipaEvents(wallet, l2TokenAddress, recipient, { txHash })).toEqual([]);
      await wallet.registerSender(AztecAddress.fromStringUnsafe(operator.l2Address), 'resolver');
      expect(await fetchSipaEvents(wallet, l2TokenAddress, recipient, { txHash })).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    'resolves addr(node, 60) through the gateway to a SIPA that is broadcast once funded',
    async () => {
      const node = rollupSetup.context.aztecNode;
      const resolved = await resolveMultichainAddr(60n);
      expect(size(resolved)).toBe(20);
      const sipa = getAddress(resolved);

      const fromBlock = await node.getBlockNumber();
      await mint(sipa);
      await retryUntil(
        async () => (await broadcastSipasSince(fromBlock)).includes(sipa.toLowerCase()),
        'coin type 60 SIPA broadcast to L2',
        120,
        1,
      );

      const baseCoinType = 0x80000000n | 8453n;
      expect(await resolveMultichainAddr(baseCoinType)).toBe('0x');
    },
    TIMEOUT,
  );

  it(
    'never broadcasts a SIPA funded by an OFAC-listed address',
    async () => {
      const node = rollupSetup.context.aztecNode;
      const blockedSipa = await resolveSipa();
      const controlSipa = await resolveSipa();
      const fromBlock = await node.getBlockNumber();

      const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpcUrl) });
      await anvil.impersonateAccount({ address: SDN_LISTED_ADDRESS });
      await anvil.setBalance({ address: SDN_LISTED_ADDRESS, value: 10n ** 18n });
      await mint(SDN_LISTED_ADDRESS);
      const listedWallet = createWalletClient({ account: SDN_LISTED_ADDRESS, chain: foundry, transport: http(rpcUrl) });
      const transferHash = await listedWallet.writeContract({
        address: depositToken,
        abi: ERC20_ABI,
        functionName: 'transfer',
        args: [blockedSipa, 1_000n],
      });
      await publicClient.waitForTransactionReceipt({ hash: transferHash });
      await mint(controlSipa);

      // The control SIPA was funded after the blocked one, so once it is broadcast the blocked one has been screened.
      await retryUntil(
        async () => (await broadcastSipasSince(fromBlock)).includes(controlSipa.toLowerCase()),
        'control SIPA broadcast to L2',
        120,
        1,
      );
      await sleep(3 * POLL_INTERVAL_MS);
      expect(await broadcastSipasSince(fromBlock)).not.toContain(blockedSipa.toLowerCase());
    },
    TIMEOUT,
  );
});
