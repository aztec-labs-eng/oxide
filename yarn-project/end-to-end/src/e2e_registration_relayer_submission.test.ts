import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger, getPrivateKeyFromIndex } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import {
  AccountRegistryAbi,
  DepositFeeStoreAbi,
  EMPTY_FEE_WAIVER,
  MockVerifierAbi,
  MockVerifierBytecode,
  OxideAccountFactoryAbi,
  PoolContract,
  buildNameClaimTypedData,
  deployAccountRegistryAndSIPAFactory,
  deployDepositFeeStore,
  deployDepositSubsidyManager,
  deployOxideAccountFactory,
  deployOxidePortal,
  deployPool,
  deployRegistrationSIPA,
  deployRegistrationTerms,
  encodeIntentPayload,
  encodeRegistrationProofs,
  encodeRegistrationRecord,
  registrationConsentDigest,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type RunConfig, openSqliteStateStore, runRelayer } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type Address,
  type Hex,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  getContract,
  http,
  keccak256,
  parseAbiItem,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';

import {
  type AztecNodeRpcServer,
  startAztecNodeRpcServer,
  stopAztecNodeRpcServer,
} from './test_utils/aztec_node_rpc.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const MAX_UINT256 = (1n << 256n) - 1n;
const TOKEN_MINT_AMOUNT = 100n * 10n ** 18n;
const REGISTRATION_MIN = 2n * 10n ** 18n;
const REGISTRATION_FEE = 1n * 10n ** 18n;
const REGISTRATION_DEPOSIT = 5n * 10n ** 18n;
const FEE_BENEFICIARY = '0x000000000000000000000000000000000000d819' as Address;
const RESOLVER_URL = 'http://resolver.local.invalid';
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
const NAME_HASH = keccak256(Buffer.from('namehash(alice.oxide.eth)'));
const USER_L2_ADDRESS = `0x${'11'.repeat(31)}22` as Hex;

interface DeployedRegistrationL1 {
  token: Address;
  registry: Address;
  registrationTerms: Address;
  registrationSIPAImplementation: Address;
  accountFactory: Address;
  depositPool: Address;
  depositFeeStore: Address;
  portal: Address;
  resolver: Address;
  depositSubsidyManager: Address;
}

describe('e2e_registration_relayer_submission', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'discovers a broadcast registration SIPA, sweeps it through the relayer, writes the name, and deploys the owner account',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
      const chainId = BigInt(l1Client.chain.id);
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(9);
      const domainOwner = privateKeyToAccount(getL1PrivateKey(8));

      await deployMulticall3(l1Client, logger);

      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });

      const l1 = await deployRegistrationL1(l1Client, {
        l1RpcUrl: readL1RpcUrl,
        domainOwner,
        sipaBroadcaster: broadcaster.address.toField(),
        priceFeed: rollupSetup.priceFeed,
        aztec: {
          rollup: l1ContractAddresses.rollupAddress.toString() as Address,
          registry: l1ContractAddresses.registryAddress.toString() as Address,
          rollupVersion: BigInt(rollupVersion),
        },
      });

      const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-registration-e2e-'));
      const statePath = path.join(dir, 'state.sqlite');
      const deploymentEnvManifestPath = path.join(dir, 'deployment-env-manifest.json');
      const store = await openSqliteStateStore(statePath, {
        chainId,
        portal: l1.portal,
        l2Token: AztecAddress.ZERO.toString(),
        rollupVersion: BigInt(rollupVersion),
        registry: l1.registry,
        sipaBroadcaster: broadcaster.address.toString(),
      });
      const shutdownRelayer = new AbortController();
      const previousRelayerPrivateKey = process.env[relayerPrivateKeyEnvVar];
      let nodeHttpServer: AztecNodeRpcServer | undefined;
      let relayerError: unknown;
      let relayerPromise: Promise<void> | undefined;
      try {
        nodeHttpServer = await startAztecNodeRpcServer(rollupSetup);
        process.env[relayerPrivateKeyEnvVar] = relayerPrivateKey;
        await writeFile(
          deploymentEnvManifestPath,
          JSON.stringify({
            schemaVersion: '3',
            shared: { accountRegistry: l1.registry },
            versions: {
              local: {
                current: {
                  version: 'local',
                  portal: l1.portal,
                  l2Token: AztecAddress.ZERO.toString(),
                  rollupVersion: String(rollupVersion),
                  enclaveUrl: '',
                  l2SipaBroadcaster: broadcaster.address.toString(),
                  operationExecutor: '0x0000000000000000000000000000000000000001',
                  fpcFunder: EthAddress.ZERO.toString(),
                },
                history: [],
              },
            },
          }),
        );

        const relayerConfig: RunConfig = {
          deploymentEnvManifestUrl: deploymentEnvManifestPath,
          version: 'local',
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          aztecNodeUrl: nodeHttpServer.url,
          modes: ['deposits'],
          signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
          state: { backend: 'sqlite', sqlitePath: statePath },
          resolverScope: 'allowlist',
          resolverAllowlist: [EthAddress.fromString(l1.resolver)],
          workerId: 'e2e-registration-relayer',
          leaseTtlMs: 30_000,
          depositPollIntervalMs: 10_000,
          disableSubmission: false,
          allowUnprofitable: true,
          depositSubmission: {
            depositSubsidyManager: EthAddress.fromString(l1.depositSubsidyManager),
            minProfit: 0n,
            retryBackoffMs: 0,
          },
        };

        relayerPromise = runRelayer(relayerConfig, { shutdownSignal: shutdownRelayer.signal }).catch(err => {
          relayerError = err;
        });

        const bootstrap = privateKeyToAccount(getL1PrivateKey(7));
        const owner = await getContract({
          address: l1.accountFactory,
          abi: OxideAccountFactoryAbi,
          client: l1Client,
        }).read.predictAccountAddress([bootstrap.address]);

        const recipient = accounts[1];
        const sharedSecretSalt = Fr.random();
        const recoveryAddress = EthAddress.fromString(l1Client.account.address);
        const recipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);

        const registrationData = encodeRegistrationRecord({
          nameHash: NAME_HASH,
          owner,
          publicKey: SECP256K1_G,
          l2Address: USER_L2_ADDRESS,
          resolver: l1.resolver,
          rollupVersion: BigInt(rollupVersion),
          beneficiaryId: 0n,
          recipientCommitment: bytesToHex(recipientCommitment.toBuffer()),
          terms: l1.registrationTerms,
        });
        const consentSig = await bootstrap.sign({
          hash: registrationConsentDigest(registrationData, chainId, l1.registry),
        });
        const claimDeadline = (await l1Client.getBlock()).timestamp + 100_000n;
        const domainAuth = {
          nonce: 1n,
          deadline: claimDeadline,
          signature: await domainOwner.signTypedData(
            buildNameClaimTypedData({
              chainId: l1Client.chain.id,
              accountRegistry: l1.registry,
              nameHash: NAME_HASH,
              userAddress: owner,
              nonce: 1n,
              deadline: claimDeadline,
            }),
          ),
        };
        const proofs = encodeRegistrationProofs({ consentSig, domainAuth, feeWaiver: EMPTY_FEE_WAIVER });

        const intentHash = keccak256(registrationData);
        const intentHashBig = BigInt(intentHash);
        const { bytesLen, fields } = packIntentPayload(
          Buffer.from(encodeIntentPayload(registrationData, proofs).slice(2), 'hex'),
        );

        await broadcaster.methods
          .broadcast_sipa(
            recipient,
            sharedSecretSalt,
            intentHashBig >> 128n,
            intentHashBig & ((1n << 128n) - 1n),
            EthAddress.fromString(l1.registrationSIPAImplementation),
            recoveryAddress,
            EthAddress.fromString(l1.depositPool),
            EthAddress.fromString(l1.depositFeeStore),
            false,
            bytesLen,
            fields,
          )
          .send({ from: recipient });

        const known = await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            const sipas = await store.listKnownSIPAs();
            return sipas.length === 1 ? sipas[0] : undefined;
          },
          'registration SIPA discovery from SIPABroadcaster broadcast',
          120,
          1,
        );

        expect(known.implementation.toString().toLowerCase()).toBe(l1.registrationSIPAImplementation.toLowerCase());
        expect(known.intentHash.toString().toLowerCase()).toBe(intentHash);

        const token = getContract({ address: l1.token, abi: TestERC20Abi, client: l1Client });
        await waitForL1(l1Client, await token.write.transfer([known.sipa.toString(), REGISTRATION_DEPOSIT]));

        const findSweepReceipt = async () => {
          assertRelayerHealthy(relayerError);
          const transfers = await l1Client.getLogs({
            address: l1.token,
            event: parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)'),
            args: { from: known.sipa.toString() },
            fromBlock: 0n,
          });
          for (const log of transfers) {
            const mined = await l1Client.getTransactionReceipt({ hash: log.transactionHash });
            if (mined.status === 'success' && mined.to?.toLowerCase() === MULTI_CALL_3_ADDRESS.toLowerCase()) {
              return mined;
            }
          }
          return undefined;
        };
        const receipt = await retryUntil(findSweepReceipt, 'registration SIPA sweep confirmation', 120, 1);
        logger.info(`registration deploy+sweep bundle gasUsed=${receipt.gasUsed}`);

        const registry = getContract({ address: l1.registry, abi: AccountRegistryAbi, client: l1Client });
        expect((await registry.read.userByNameHash([NAME_HASH])).toLowerCase()).toBe(owner.toLowerCase());
        const user = await registry.read.getUser([owner]);
        expect(user.nameHash).toBe(NAME_HASH);
        expect(user.l2Address).toBe(USER_L2_ADDRESS);
        expect(user.rollupVersion).toBe(BigInt(rollupVersion));
        expect(user.publicKey.x).toBe(SECP256K1_G.x);
        expect(user.publicKey.y).toBe(SECP256K1_G.y);
        expect(user.resolver.toLowerCase()).toBe(l1.resolver.toLowerCase());

        const ownerCode = await l1Client.getCode({ address: owner });
        expect(ownerCode).toBeDefined();
        expect(ownerCode).not.toBe('0x');

        const depositFee = await getContract({
          address: l1.depositFeeStore,
          abi: DepositFeeStoreAbi,
          client: l1Client,
        }).read.depositFee([l1.token]);
        expect(await token.read.balanceOf([FEE_BENEFICIARY])).toBe(REGISTRATION_FEE);
        expect(await token.read.balanceOf([l1.portal])).toBe(REGISTRATION_DEPOSIT - REGISTRATION_FEE - depositFee);
        expect(await token.read.balanceOf([known.sipa.toString()])).toBe(0n);

        await retryUntil(
          async () => {
            assertRelayerHealthy(relayerError);
            return (await store.listPendingSIPASweeps()).length === 0 ? true : undefined;
          },
          'pending registration sweep cleanup',
          120,
          1,
        );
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

async function deployRegistrationL1(
  l1Client: ExtendedViemWalletClient,
  args: {
    l1RpcUrl: string;
    domainOwner: PrivateKeyAccount;
    sipaBroadcaster: Fr;
    priceFeed: EthAddress;
    aztec: {
      rollup: Address;
      registry: Address;
      rollupVersion: bigint;
    };
  },
): Promise<DeployedRegistrationL1> {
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
  const accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
  const { accountRegistry: registry } = await deployAccountRegistryAndSIPAFactory(
    l1Client,
    publicClient,
    verifier,
    args.domainOwner.address,
    accountFactory,
  );
  const registrationSIPAImplementation = await deployRegistrationSIPA(l1Client, publicClient);
  const registrationTerms = await deployRegistrationTerms(
    l1Client,
    publicClient,
    registry,
    registrationSIPAImplementation,
    token,
    REGISTRATION_MIN,
    REGISTRATION_FEE,
    FEE_BENEFICIARY,
  );
  const domainOwnerWallet = createWalletClient({
    account: args.domainOwner,
    chain: l1Client.chain,
    transport: http(args.l1RpcUrl),
  });
  await waitForL1(
    l1Client,
    await domainOwnerWallet.writeContract({
      address: registry,
      abi: AccountRegistryAbi,
      functionName: 'addSIPAImplementation',
      args: [registrationSIPAImplementation],
    }),
  );
  await waitForL1(
    l1Client,
    await domainOwnerWallet.writeContract({
      address: registry,
      abi: AccountRegistryAbi,
      functionName: 'setRegistrationTerms',
      args: [registrationTerms],
    }),
  );

  const owner = EthAddress.fromString(l1Client.account.address);
  const depositPool = await deployPool(
    l1Client,
    EthAddress.fromString(args.aztec.rollup),
    owner,
    EthAddress.fromString(registry),
  );
  const depositPoolAddress = depositPool.toString() as Address;
  const depositFeeStore = await deployDepositFeeStore(l1Client);
  const depositFeeStoreAddress = depositFeeStore.toString() as Address;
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
    await deployDepositSubsidyManager(l1Client, owner, EthAddress.fromString(portalAddress), args.priceFeed)
  ).toString() as Address;
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: registry,
      abi: AccountRegistryAbi,
      functionName: 'resolverSignup',
      args: [
        {
          publicKey: SECP256K1_G,
          l2Address: `0x${'11'.repeat(32)}`,
          url: RESOLVER_URL,
          depositPool: depositPoolAddress,
          depositFeeStore: depositFeeStoreAddress,
        },
      ],
    }),
  );

  return {
    token,
    registry,
    registrationTerms,
    registrationSIPAImplementation,
    accountFactory,
    depositPool: depositPoolAddress,
    depositFeeStore: depositFeeStoreAddress,
    portal: portalAddress,
    resolver: l1Client.account.address,
    depositSubsidyManager,
  };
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
