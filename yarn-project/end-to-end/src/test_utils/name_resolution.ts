// Shared on-chain setup for the name-resolution e2e tests
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  type UserArg,
  buildNameClaimTypedData,
  computeUserSignupChallenge,
  deployContract,
  deployMockDepositPool,
  deployRegistry,
  deployResolverVerifier,
  resolverSignup,
  userSignup,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
  keccak256,
  parseAbi,
  stringToHex,
  toBytes,
} from 'viem';
import { foundry } from 'viem/chains';

import { bytes32, p256PublicKey, webAuthnSign } from '../utils.js';

export const ROLLUP_VERSION = 7n;
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export const SECONDS_PER_DAY = 86_400n;

export const DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
export const DOMAIN_OWNER_PRIVATE_KEY = '0x5de4111a61a263f3b1036667d674c8d5fdf8bde79c046129b6f0718288d67e0d';

export const NAME = '0x05616c696365056f7869646503657468' as Hex;
export const NAME_HASH = keccak256(toBytes('namehash(alice.oxide.eth)'));
export const USER_IDENTIFIER = bytes32(0xa11cen);
export const USER_L2_ADDRESS =
  AztecAddress.fromBigInt(0x0ead00000000000000000000000000000000000000000000000000000000bee0n);
export const USER_PUBLIC_KEY = new Secp256k1Point(
  0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9bn,
  0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4n,
);
export const CIRCUIT_RESOLVER_PRIVATE_KEY = toBufferBE(
  0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdefn,
  32,
);
export const RESOLVER_PUBLIC_KEY = Secp256k1Point.fromSec1(
  secp256k1.publicKeyCreate(CIRCUIT_RESOLVER_PRIVATE_KEY, false),
);

export const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

export function hashToScalar(label: string, modulus: bigint): bigint {
  const scalar = BigInt(keccak256(toBytes(label))) % modulus;
  return scalar === 0n ? 1n : scalar;
}

export type ResolverStack = {
  verifierAddress: Address;
  depositPoolAddress: Address;
  depositFeeStoreAddress: Address;
  registryAddress: Address;
};

/** Deploys the resolver verifier, a mock deposit pool, the deposit fee store, and the Registry. */
export async function deployResolverStack(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  deployer: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
}): Promise<ResolverStack> {
  const { deployerWallet, publicClient, deployer, domainOwner } = params;
  const verifierAddress = await deployResolverVerifier(deployerWallet, publicClient);
  const depositPoolAddress = await deployMockDepositPool(deployerWallet, publicClient, ROLLUP_VERSION);
  const depositFeeStoreAddress = await deployContract(
    deployerWallet,
    publicClient,
    DepositFeeStoreAbi,
    DepositFeeStoreBytecode,
    [deployer.address],
  );
  const registryAddress = await deployRegistry(deployerWallet, publicClient, verifierAddress, domainOwner.address);
  return { verifierAddress, depositPoolAddress, depositFeeStoreAddress, registryAddress };
}

/** Registers the resolver (pointing at `resolverUrl`) and signs up the test user `alice.oxide.eth`. */
export async function registerResolverAndUser(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  deployer: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
  registryAddress: Address;
  depositPoolAddress: Address;
  depositFeeStoreAddress: Address;
  resolverUrl: string;
}): Promise<void> {
  const { deployerWallet, publicClient, deployer, domainOwner, registryAddress } = params;

  await resolverSignup(deployerWallet, publicClient, registryAddress, {
    stealthPublicKey: RESOLVER_PUBLIC_KEY.toCoordinates(),
    url: params.resolverUrl,
    depositPool: params.depositPoolAddress,
    depositFeeStore: params.depositFeeStoreAddress,
  });

  const p256PrivateKey = hashToScalar('p256-key-1', P256_N);
  const authKey = p256PublicKey(p256PrivateKey);
  const user: UserArg = {
    nameHash: NAME_HASH,
    l2Address: USER_L2_ADDRESS.toString() as Hex,
    rollupVersion: ROLLUP_VERSION,
    stealthPublicKey: USER_PUBLIC_KEY.toCoordinates(),
    authKeys: [{ key: authKey, metadata: stringToHex('passkey:alice') }],
    resolver: deployer.address,
  };
  const deadline = (await publicClient.getBlock()).timestamp + 1_000n;
  const signupChallenge = computeUserSignupChallenge({
    chainId: foundry.id,
    registry: registryAddress,
    userIdentifier: USER_IDENTIFIER,
    user,
    deadline,
  });
  const webAuthn = webAuthnSign(p256PrivateKey, signupChallenge);
  const domainNonce = 1n;
  const domainAuth = {
    nonce: domainNonce,
    deadline,
    signature: await domainOwner.signTypedData(
      buildNameClaimTypedData({
        chainId: foundry.id,
        registry: registryAddress,
        nameHash: NAME_HASH,
        key: authKey,
        nonce: domainNonce,
        deadline,
      }),
    ),
  };
  await userSignup(
    deployerWallet,
    publicClient,
    registryAddress,
    USER_IDENTIFIER,
    user,
    deadline,
    webAuthn,
    domainAuth,
  );
}
