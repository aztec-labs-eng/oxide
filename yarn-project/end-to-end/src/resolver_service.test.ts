import { toBufferBE } from '@aztec-labs/foundation/bigint-buffer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  SipaIntent,
  TestERC20Abi,
  TestERC20Bytecode,
  deployContract,
  encodeDepositIntentData,
  predictSIPA,
  readSIPAImplementation,
} from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { computeSharedSecretSalt, deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { type RunningGatewayService, loadConfig, runGateway } from '@oxide/resolver-service';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseAbiParameters,
  size,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { type L1Chain, startL1Chain } from './test_utils/l1/chain.js';
import {
  ADDR_RESOLVER_ABI,
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  DEPLOYER_PRIVATE_KEY,
  DOMAIN_OWNER_PRIVATE_KEY,
  NAME,
  NAME_HASH,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  ROLLUP_VERSION,
  SECONDS_PER_DAY,
  USER_L2_ADDRESS,
  USER_PRIVATE_KEY,
  deployResolverStack,
  registerResolverOperatorAndUser,
} from './test_utils/resolver/name_resolution.js';

const MULTICHAIN_ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node, uint256 coinType) view returns (bytes)']);
const RESOLVE_ABI = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);

const TIMEOUT = 600_000;

/** The key the recipient derives its SIPAs with. The wallet keeps it; the resolver sees only its public key. */
const RECIPIENT_SIPA_PRIVATE_KEY = toBufferBE(0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eedn, 32);
const RECIPIENT_SIPA_PUBLIC_KEY = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(RECIPIENT_SIPA_PRIVATE_KEY, false));

describe('resolver service e2e', () => {
  const deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
  const user = privateKeyToAccount(USER_PRIVATE_KEY);
  const domainOwner = privateKeyToAccount(DOMAIN_OWNER_PRIVATE_KEY);

  let chain: L1Chain;
  // ccipRead is on: the OffchainLookup revert is followed to the gateway, then to resolveWithProof.
  let publicClient: PublicClient;
  let sipaFactoryAddress: Address;
  let sipaResolverAddress: Address;
  let forwardingTableAddress: Address;
  let service: RunningGatewayService;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    chain = await startL1Chain();
    publicClient = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
    const deployerWallet = chain.walletFor(deployer);

    // The gateway refuses a name unless the portal of a deposit token is open, so the portal holds a real token.
    const depositToken = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);
    let nameRegistryAddress: Address;
    let accountMetadataRegistryAddress: Address;
    ({
      forwardingTableAddress,
      nameRegistryAddress,
      accountMetadataRegistryAddress,
      sipaFactoryAddress,
      sipaResolverAddress,
    } = await deployResolverStack({ deployerWallet, publicClient, deployer, domainOwner, underlying: depositToken }));

    process.env.OXIDE_RESOLVER_PRIVATE_KEY = bytesToHex(CIRCUIT_RESOLVER_PRIVATE_KEY);
    process.env.OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS = nameRegistryAddress;
    process.env.OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS = sipaFactoryAddress;
    process.env.OXIDE_RESOLVER_ADDRESS = sipaResolverAddress;
    process.env.OXIDE_RESOLVER_L1_RPC_URL = chain.rpcUrl;
    process.env.OXIDE_RESOLVER_DATA_DIR = await mkdtemp(join(tmpdir(), 'resolver-service-'));
    process.env.OXIDE_RESOLVER_HTTP_PORT = '0';
    process.env.OXIDE_RESOLVER_DEPOSIT_TOKENS = depositToken;
    // The production limiter is fleet-wide, so the test runs it against the workflow's valkey service.
    process.env.OXIDE_RESOLVER_REDIS_URL = process.env.OXIDE_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    service = await runGateway(loadConfig());

    await registerResolverOperatorAndUser({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
      user,
      nameRegistryAddress,
      accountMetadataRegistryAddress,
      forwardingTableAddress,
      resolverUrl: `http://127.0.0.1:${service.gateway.port}/{sender}/{data}.json`,
      userPublicKey: RECIPIENT_SIPA_PUBLIC_KEY,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await service?.stop();
    await chain?.stop();
  });

  const resolveSipa = async (): Promise<Address> => {
    const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
    const result = await publicClient.readContract({
      address: sipaResolverAddress,
      abi: RESOLVE_ABI,
      functionName: 'resolve',
      args: [NAME, resolveData],
    });
    const [sipa] = decodeAbiParameters(parseAbiParameters('address'), result);
    return getAddress(sipa);
  };

  /** Resolves ENSIP-9 `addr(node, coinType)` and decodes the result as viem's `getEnsAddress` does. */
  const resolveMultichainAddr = async (coinType: bigint): Promise<Hex> => {
    const args = [NAME_HASH, coinType] as const;
    const resolveData = encodeFunctionData({ abi: MULTICHAIN_ADDR_RESOLVER_ABI, functionName: 'addr', args });
    const result = await publicClient.readContract({
      address: sipaResolverAddress,
      abi: RESOLVE_ABI,
      functionName: 'resolve',
      args: [NAME, resolveData],
    });
    return decodeFunctionResult({ abi: MULTICHAIN_ADDR_RESOLVER_ABI, functionName: 'addr', args, data: result });
  };

  /**
   * The SIPA that the recipient derives for `(day, nonce)` with its own private key and the resolver public key, the
   * way a wallet discovers its SIPAs without a notification. ECDH gives the same shared point as the gateway, which
   * uses the recipient public key and the resolver private key.
   */
  const deriveSipa = async (day: number, nonce: number): Promise<Address> => {
    const sharedSecretSalt = computeSharedSecretSalt(
      RESOLVER_OPERATOR_PUBLIC_KEY,
      RECIPIENT_SIPA_PRIVATE_KEY,
      day,
      nonce,
    );
    const recipientCommitment = bytesToHex(
      (await computeRecipientCommitment(sharedSecretSalt, USER_L2_ADDRESS)).toBuffer(),
    );
    const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.fromString(user.address));
    const implementation = await readSIPAImplementation(publicClient, sipaFactoryAddress, SipaIntent.Deposit);
    return getAddress(
      await predictSIPA(
        publicClient,
        sipaFactoryAddress,
        implementation,
        keccak256(encodeDepositIntentData(recipientCommitment)),
        recoveryCommitment.toString(),
        ROLLUP_VERSION,
        true,
        forwardingTableAddress,
      ),
    );
  };

  it(
    'resolves a name to a fresh SIPA for each lookup, and the recipient derives each one from its own key',
    async () => {
      const day = Number((await publicClient.getBlock()).timestamp / SECONDS_PER_DAY);
      const first = await resolveSipa();
      const second = await resolveSipa();
      expect(second).not.toBe(first);

      // The gateway hands out the nonces of a day in sequence from 0, so the recipient finds both by scanning them.
      expect(await deriveSipa(day, 0)).toBe(first);
      expect(await deriveSipa(day, 1)).toBe(second);
    },
    TIMEOUT,
  );

  it(
    'resolves addr(node, 60) to a SIPA and no address for another coin type',
    async () => {
      const resolved = await resolveMultichainAddr(60n);
      expect(size(resolved)).toBe(20);

      const baseCoinType = 0x80000000n | 8453n;
      expect(await resolveMultichainAddr(baseCoinType)).toBe('0x');
    },
    TIMEOUT,
  );
});
