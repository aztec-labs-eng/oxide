// Shared on-chain setup for the name-resolution e2e tests
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  MockDepositPoolAbi,
  type UserRecordArg,
  buildNameClaimTypedData,
  claimName,
  deployContract,
  deployMockDepositPool,
  deployNameRegistryStack,
  deployResolverVerifierAndZkTranscriptLib,
  deploySIPAImplementations,
  setResolverOperator,
  setUserRecord,
  updateRegistrationController,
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

export const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

export type ResolverStack = {
  verifierAddress: Address;
  depositPoolAddress: Address;
  depositFeeStoreAddress: Address;
  nameRegistryAddress: Address;
  accountMetadataRegistryAddress: Address;
  sipaFactoryAddress: Address;
  sipaResolverAddress: Address;
  /** The deposit-intent implementation serving {@link ROLLUP_VERSION}, blessed on the factory. Resolutions are
   *  predicted against it. */
  depositSIPAImplementation: Address;
};

/** Deploys the resolver verifier, a mock deposit pool, the deposit fee store, the name-resolution stack
 * (SIPAFactory + NameRegistry + AccountMetadataRegistry + wired SIPAResolver), and the pool's intent
 * implementations, blessed on the factory. */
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
  const { nameRegistry, accountMetadataRegistry, sipaFactory, sipaResolver } = await deployNameRegistryStack(
    deployerWallet,
    publicClient,
    verifierAddress,
    domainOwner.address,
  );
  // `bless` checks the implementation's fee store against its pool's, so the stand-in pool has to name the same one.
  await deployerWallet.writeContract({
    address: depositPoolAddress,
    abi: MockDepositPoolAbi,
    functionName: 'setFeeStore',
    args: [depositFeeStoreAddress],
    chain: null,
    account: deployerWallet.account!,
  });
  const { depositSIPAImplementation } = await deploySIPAImplementations(deployerWallet, publicClient, {
    sipaFactory,
    depositPool: depositPoolAddress,
    depositFeeStore: depositFeeStoreAddress,
  });
  return {
    verifierAddress,
    depositPoolAddress,
    depositFeeStoreAddress,
    nameRegistryAddress: nameRegistry,
    accountMetadataRegistryAddress: accountMetadataRegistry,
    sipaFactoryAddress: sipaFactory,
    sipaResolverAddress: sipaResolver,
    depositSIPAImplementation,
  };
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
  depositPoolAddress: Address;
  depositFeeStoreAddress: Address;
  resolverUrl: string;
}): Promise<void> {
  const { deployerWallet, publicClient, deployer, domainOwner, user, nameRegistryAddress } = params;
  const { accountMetadataRegistryAddress } = params;

  await setResolverOperator(deployerWallet, publicClient, accountMetadataRegistryAddress, {
    publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
    l2Address: RESOLVER_OPERATOR_L2_ADDRESS.toString() as Hex,
    url: params.resolverUrl,
    oxidePortal: params.depositPoolAddress,
    depositFeeStore: params.depositFeeStoreAddress,
  });

  const record: UserRecordArg = {
    l2Address: USER_L2_ADDRESS.toString() as Hex,
    rollupVersion: ROLLUP_VERSION,
    publicKey: USER_PUBLIC_KEY.toCoordinates(),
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
