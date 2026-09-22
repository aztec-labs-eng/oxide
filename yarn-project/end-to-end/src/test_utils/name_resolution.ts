// Shared on-chain setup for the name-resolution e2e tests
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  type G1PointArg,
  type G2PointArg,
  type UserRecordArg,
  buildNameClaimTypedData,
  claimName,
  deployMockPortal,
  deployNameRegistryStack,
  deployResolverV2Stack,
  deployResolverVerifierAndZkTranscriptLib,
  deploySIPAImplementations,
  setResolverOperator,
  setUserRecord,
  updateRegistrationController,
  updateResolver,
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
} from 'viem';
import { foundry } from 'viem/chains';

export const ROLLUP_VERSION = 7n;
export const SECONDS_PER_DAY = 86_400n;

// Anvil account [3]. Accounts [0]-[2] are taken by the sandbox (sequencer publisher, the
// RollupSetup test-side L1 client, prover publisher) — sharing them races their nonces under
// interval mining.
export const DEPLOYER_PRIVATE_KEY = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
// Anvil account [5] — a funded EOA that acts as the user's identity in the registries.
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

/** The user's BN254 G2 key B2 = [b]g2 and the operator's pair (A1, A2) = ([a]g1, [a]g2), from fixed test scalars. */
export const USER_BN254_SCALAR = 7n;
const RESOLVER_BN254_SCALAR = 42n;

/** The operator BN254 scalar `a`. */
export const RESOLVER_BN254_KEY = `0x${RESOLVER_BN254_SCALAR.toString(16).padStart(64, '0')}` as Hex;
/** A fixed `K_nonce_master` for the v2 resolver service under test. */
export const RESOLVER_NONCE_MASTER_KEY = `0x${'33'.repeat(32)}` as Hex;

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
  portalAddress: Address;
  nameRegistryAddress: Address;
  accountMetadataRegistryAddress: Address;
  sipaFactoryAddress: Address;
  sipaResolverAddress: Address;
  /** The deposit-intent implementation serving {@link ROLLUP_VERSION}, blessed on the factory. Resolutions are
   *  predicted against it. */
  depositSIPAImplementation: Address;
};

/** The underlying a {@link deployMockPortal} portal reports. Resolution-only e2e never sweeps, so no token is
 *  deployed for it; the implementations only read the address at construction. */
export const MOCK_PORTAL_UNDERLYING = `0x${'ee'.repeat(20)}` as Address;

/** Deploys the resolver verifier, a mock portal, the name-resolution stack
 * (SIPAFactory + NameRegistry + AccountMetadataRegistry + wired SIPAResolver), and the portal's intent
 * implementations, blessed on the factory. */
export async function deployResolverStack(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  deployer: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
}): Promise<ResolverStack> {
  const { deployerWallet, publicClient, domainOwner } = params;
  const { verifier: verifierAddress } = await deployResolverVerifierAndZkTranscriptLib(deployerWallet, publicClient);
  const portalAddress = await deployMockPortal(deployerWallet, publicClient, MOCK_PORTAL_UNDERLYING, ROLLUP_VERSION);
  // Resolution-only e2e: registration-by-deposit is not exercised, so no real RegistrationController is deployed —
  // `registerResolverOperatorAndUser` blesses the deployer EOA as a stand-in controller instead.
  const { nameRegistry, accountMetadataRegistry, sipaFactory, sipaResolver } = await deployNameRegistryStack(
    deployerWallet,
    publicClient,
    verifierAddress,
    domainOwner.address,
  );
  const { depositSIPAImplementation } = await deploySIPAImplementations(deployerWallet, publicClient, {
    sipaFactory,
    portal: portalAddress,
    nameRegistry,
  });
  return {
    verifierAddress,
    portalAddress,
    nameRegistryAddress: nameRegistry,
    accountMetadataRegistryAddress: accountMetadataRegistry,
    sipaFactoryAddress: sipaFactory,
    sipaResolverAddress: sipaResolver,
    depositSIPAImplementation,
  };
}

/** Deploys the SIPA v2 resolution stack and makes it the name registry's resolver module. */
export async function deployAndInstallResolverV2(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  nameRegistryAddress: Address;
  sipaFactoryAddress: Address;
  /** The portal the v2 deposit implementation settles into; the module reads it off the factory per resolution. */
  portalAddress: Address;
}): Promise<Address> {
  const { resolverV2 } = await deployResolverV2Stack(
    params.deployerWallet,
    params.publicClient,
    params.nameRegistryAddress,
    params.sipaFactoryAddress,
    params.portalAddress,
  );
  await updateResolver(params.deployerWallet, params.publicClient, params.nameRegistryAddress, resolverV2);
  return resolverV2;
}

/**
 * Registers the resolver operator (pointing at `resolverUrl`) and signs up the test user `alice.oxide.eth`: the
 * domain owner authorizes the user's address to claim the name, then the record is written for that address.
 */
export async function registerResolverOperatorAndUser(params: {
  deployerWallet: WalletClient;
  publicClient: PublicClient;
  deployer: PrivateKeyAccount;
  domainOwner: PrivateKeyAccount;
  user: PrivateKeyAccount;
  nameRegistryAddress: Address;
  accountMetadataRegistryAddress: Address;
  portalAddress: Address;
  resolverUrl: string;
  /** The registered L2 address; a real sandbox account lets the test read the user's SIPA notes. */
  userL2Address?: Hex;
}): Promise<void> {
  const { deployerWallet, publicClient, deployer, domainOwner, user, nameRegistryAddress } = params;
  const { accountMetadataRegistryAddress } = params;

  await setResolverOperator(deployerWallet, publicClient, accountMetadataRegistryAddress, {
    publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
    bn254KeyG1: RESOLVER_OPERATOR_BN254_G1,
    bn254KeyG2: RESOLVER_OPERATOR_BN254_G2,
    l2Address: RESOLVER_OPERATOR_L2_ADDRESS.toString() as Hex,
    url: params.resolverUrl,
    oxidePortal: params.portalAddress,
  });

  const record: UserRecordArg = {
    l2Address: params.userL2Address ?? (USER_L2_ADDRESS.toString() as Hex),
    rollupVersion: ROLLUP_VERSION,
    publicKey: USER_PUBLIC_KEY.toCoordinates(),
    bn254Key: USER_BN254_KEY,
    resolverOperator: deployer.address,
  };
  const deadline = (await publicClient.getBlock()).timestamp + 1_000n;
  const domainNonce = 1n;
  const domainAuth = {
    nonce: domainNonce,
    deadline,
    signature: await domainOwner.signTypedData(
      buildNameClaimTypedData({
        chainId: foundry.id,
        nameRegistry: nameRegistryAddress,
        nameHash: NAME_HASH,
        userAddress: user.address,
        nonce: domainNonce,
        deadline,
      }),
    ),
  };
  // Name claims and controller-driven record writes are gated on the blessed registration controller. This
  // resolution e2e never exercises registration-by-deposit, so the deployer EOA is blessed as a stand-in controller.
  await updateRegistrationController(deployerWallet, publicClient, nameRegistryAddress, deployer.address);
  await claimName(deployerWallet, publicClient, nameRegistryAddress, NAME_HASH, user.address, domainAuth);
  await setUserRecord(deployerWallet, publicClient, accountMetadataRegistryAddress, user.address, record);
}
