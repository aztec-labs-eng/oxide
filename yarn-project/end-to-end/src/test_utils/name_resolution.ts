// Shared on-chain setup for the name-resolution e2e tests
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  type G1PointArg,
  type G2PointArg,
  type UserArg,
  buildNameClaimTypedData,
  deployAccountRegistryStack,
  deployContract,
  deployMockDepositPool,
  deployResolverVerifierAndZkTranscriptLib,
  registerUser,
  updateOperatorPublicKey,
  updateRegistrationController,
  updateResolverOperator,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { bn254 } from '@noble/curves/bn254';
import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
  keccak256,
  parseAbi,
  toBytes,
  zeroAddress,
} from 'viem';
import { foundry } from 'viem/chains';

export const ROLLUP_VERSION = 7n;
export const SECONDS_PER_DAY = 86_400n;

// Anvil account [3]. Accounts [0]-[2] are taken by the sandbox (sequencer publisher, the
// RollupSetup test-side L1 client, prover publisher) — sharing them races their nonces under
// interval mining.
export const DEPLOYER_PRIVATE_KEY = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
// Anvil account [5] — a funded EOA that acts as the user's identity in the AccountRegistry.
export const USER_PRIVATE_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
export const DOMAIN_OWNER_PRIVATE_KEY = '0x5de4111a61a263f3b1036667d674c8d5fdf8bde79c046129b6f0718288d67e0d';

export const NAME = '0x05616c696365056f7869646503657468' as Hex;
export const NAME_HASH = keccak256(toBytes('namehash(alice.oxide.eth)'));
export const USER_L2_ADDRESS =
  AztecAddress.fromBigIntUnsafe(0x0ead00000000000000000000000000000000000000000000000000000000bee0n);
export const USER_PUBLIC_KEY = new Secp256k1Point(
  0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9bn,
  0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4n,
);
export const CIRCUIT_RESOLVER_PRIVATE_KEY = toBufferBE(
  0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdefn,
  32,
);
export const RESOLVER_OPERATOR_PUBLIC_KEY = Secp256k1Point.fromSec1(
  secp256k1.publicKeyCreate(CIRCUIT_RESOLVER_PRIVATE_KEY, false),
);
export const RESOLVER_OPERATOR_L2_ADDRESS = AztecAddress.fromBigIntUnsafe(0xc0ffeen);

/** The user's BN254 G2 key B2 = [b]g2 and the operator's pair (A1, A2) = ([a]g1, [a]g2), from fixed test scalars.
 * G2 coordinates convert from noble's {c0: real, c1: imaginary} to EIP-197 imaginary-first order. The registry
 * validates B2's subgroup and the pair's shared scalar on the writes below; the v1 resolution flow itself never
 * reads these keys. */
const USER_BN254_SCALAR = 7n;
const RESOLVER_BN254_SCALAR = 42n;

function toG2Arg(point: typeof bn254.G2.ProjectivePoint.BASE): G2PointArg {
  const affine = point.toAffine();
  return { xIm: affine.x.c1, xRe: affine.x.c0, yIm: affine.y.c1, yRe: affine.y.c0 };
}

export const USER_BN254_KEY: G2PointArg = toG2Arg(bn254.G2.ProjectivePoint.BASE.multiply(USER_BN254_SCALAR));
export const RESOLVER_OPERATOR_BN254_G1: G1PointArg = (() => {
  const affine = bn254.G1.ProjectivePoint.BASE.multiply(RESOLVER_BN254_SCALAR).toAffine();
  return { x: affine.x, y: affine.y };
})();
export const RESOLVER_OPERATOR_BN254_G2: G2PointArg = toG2Arg(
  bn254.G2.ProjectivePoint.BASE.multiply(RESOLVER_BN254_SCALAR),
);

export const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

export type ResolverStack = {
  verifierAddress: Address;
  depositPoolAddress: Address;
  depositFeeStoreAddress: Address;
  registryAddress: Address;
  sipaFactoryAddress: Address;
  sipaResolverAddress: Address;
};

/** Deploys the resolver verifier, a mock deposit pool, the deposit fee store, and the SIPA registry stack
 * (SIPAFactory + AccountRegistry + wired SIPAResolver). */
export async function deployResolverStack(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  deployer: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
}): Promise<ResolverStack> {
  const { deployerWallet, publicClient, domainOwner } = params;
  const { verifier: verifierAddress } = await deployResolverVerifierAndZkTranscriptLib(deployerWallet, publicClient);
  const depositPoolAddress = await deployMockDepositPool(deployerWallet, publicClient, ROLLUP_VERSION);
  const depositFeeStoreAddress = await deployContract(
    deployerWallet,
    publicClient,
    DepositFeeStoreAbi,
    DepositFeeStoreBytecode,
    [],
  );
  // Resolution-only e2e: registration-by-deposit is not exercised, so no real RegistrationController is deployed —
  // `registerResolverOperatorAndUser` blesses the deployer EOA as a stand-in controller instead.
  const { accountRegistry, sipaFactory, sipaResolver } = await deployAccountRegistryStack(
    deployerWallet,
    publicClient,
    verifierAddress,
    domainOwner.address,
  );
  return {
    verifierAddress,
    depositPoolAddress,
    depositFeeStoreAddress,
    registryAddress: accountRegistry,
    sipaFactoryAddress: sipaFactory,
    sipaResolverAddress: sipaResolver,
  };
}

/**
 * Registers the resolver operator (pointing at `resolverUrl`) and signs up the test user `alice.oxide.eth`. The user is keyed by
 * its own address; the domain owner authorizes that address to claim the name.
 */
export async function registerResolverOperatorAndUser(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  deployer: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
  user: PrivateKeyAccount;
  registryAddress: Address;
  sipaResolverAddress: Address;
  depositPoolAddress: Address;
  depositFeeStoreAddress: Address;
  resolverUrl: string;
}): Promise<void> {
  const { deployerWallet, publicClient, deployer, domainOwner, user, registryAddress } = params;

  await updateResolverOperator(deployerWallet, publicClient, registryAddress, {
    bn254KeyG1: RESOLVER_OPERATOR_BN254_G1,
    bn254KeyG2: RESOLVER_OPERATOR_BN254_G2,
    l2Address: RESOLVER_OPERATOR_L2_ADDRESS.toString() as Hex,
    url: params.resolverUrl,
    oxidePortal: params.depositPoolAddress,
    depositFeeStore: params.depositFeeStoreAddress,
  });

  // The circuit key lives on the resolution module, not the registry: the point resolveWithProof binds the proof's
  // resolver key to.
  await updateOperatorPublicKey(
    deployerWallet,
    publicClient,
    params.sipaResolverAddress,
    RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
  );

  const userRecord: UserArg = {
    nameHash: NAME_HASH,
    l2Address: USER_L2_ADDRESS.toString() as Hex,
    rollupVersion: ROLLUP_VERSION,
    publicKey: USER_PUBLIC_KEY.toCoordinates(),
    bn254Key: USER_BN254_KEY,
    resolverOperator: deployer.address,
    resolver: zeroAddress, // ignored: registration stamps the registry's latest module
  };
  const deadline = (await publicClient.getBlock()).timestamp + 1_000n;
  const domainNonce = 1n;
  const domainAuth = {
    nonce: domainNonce,
    deadline,
    signature: await domainOwner.signTypedData(
      buildNameClaimTypedData({
        chainId: foundry.id,
        accountRegistry: registryAddress,
        nameHash: NAME_HASH,
        userAddress: user.address,
        nonce: domainNonce,
        deadline,
      }),
    ),
  };
  // Records are only created through `registerUser`, gated on the blessed registration controller. This resolution
  // e2e never exercises registration-by-deposit, so the deployer EOA is blessed as a stand-in controller and drives
  // the registration directly.
  await updateRegistrationController(deployerWallet, publicClient, registryAddress, deployer.address);
  await registerUser(deployerWallet, publicClient, registryAddress, user.address, userRecord, domainAuth);
}
