import {
  type Address,
  type Hex,
  type PublicClient,
  type TypedDataDefinition,
  type WalletClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  zeroAddress,
  zeroHash,
} from 'viem';

import { AccountRegistryAbi } from './artifacts.js';

export const SIPA_V1_PROFILE_ID = '0x88bcc0f1c97b8cdfc96317efe96ddb8b2ccb1febca59b384f2da54e656068c0b' as const;

export type K1PointArg = { x: bigint; y: bigint };
export type UserArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  publicKey: K1PointArg;
  resolverOperator: Address;
  /** Obsolete compatibility input. The v1 profile codec does not store this value. */
  resolver?: Address;
  profileId?: Hex;
};
export type UserIdentityArg = { nameHash: Hex; activeProfileId: Hex };
export type DomainAuthArg = { nonce: bigint; deadline: bigint; signature: Hex };
export type ResolverOperatorArg = {
  publicKey: K1PointArg;
  l2Address: Hex;
  url: string;
  oxidePortal: Address;
  depositFeeStore: Address;
};
export type NameClaimTypedDataArgs = {
  chainId: bigint | number;
  accountRegistry: Address;
  nameHash: Hex;
  userAddress: Address;
  nonce: bigint;
  deadline: bigint;
};

const K1_POINT = {
  type: 'tuple',
  components: [
    { name: 'x', type: 'uint256' },
    { name: 'y', type: 'uint256' },
  ],
} as const;

const SIPA_V1_USER_RECORD_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'l2Address', type: 'bytes32' },
      { name: 'rollupVersion', type: 'uint256' },
      { name: 'publicKey', ...K1_POINT },
      { name: 'resolverOperator', type: 'address' },
    ],
  },
] as const;

const SIPA_V1_OPERATOR_RECORD_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'publicKey', ...K1_POINT },
      { name: 'l2Address', type: 'bytes32' },
      { name: 'url', type: 'string' },
      { name: 'oxidePortal', type: 'address' },
      { name: 'depositFeeStore', type: 'address' },
    ],
  },
] as const;

const USER_RECORD_ENVELOPE_ABI = [
  { type: 'address' },
  { type: 'bytes32' },
  { type: 'bytes32' },
  { type: 'bytes' },
] as const;

function requireSipaV1Profile(profileId: Hex): void {
  if (profileId !== SIPA_V1_PROFILE_ID) {
    throw new Error(`SIPA v1 codec cannot process resolution profile: ${profileId}`);
  }
}

const NAME_CLAIM_TYPES = {
  NameClaim: [
    { name: 'nameHash', type: 'bytes32' },
    { name: 'userAddress', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
export type NameClaimTypedData = TypedDataDefinition<typeof NAME_CLAIM_TYPES, 'NameClaim'>;

export function buildNameClaimTypedData(args: NameClaimTypedDataArgs): NameClaimTypedData {
  return {
    domain: {
      name: 'Oxide AccountRegistry',
      version: '1',
      chainId: args.chainId,
      verifyingContract: args.accountRegistry,
    },
    primaryType: 'NameClaim',
    types: NAME_CLAIM_TYPES,
    message: {
      nameHash: args.nameHash,
      userAddress: args.userAddress,
      nonce: args.nonce,
      deadline: args.deadline,
    },
  };
}

export function encodeSipaV1UserProfile(user: UserArg): Hex {
  requireSipaV1Profile(user.profileId ?? SIPA_V1_PROFILE_ID);
  return encodeAbiParameters(SIPA_V1_USER_RECORD_ABI, [user]);
}

export function decodeSipaV1UserProfile(data: Hex): Omit<UserArg, 'nameHash'> {
  const [user] = decodeAbiParameters(SIPA_V1_USER_RECORD_ABI, data);
  return user as Omit<UserArg, 'nameHash'>;
}

export function encodeSipaV1OperatorProfile(operator: ResolverOperatorArg): Hex {
  return encodeAbiParameters(SIPA_V1_OPERATOR_RECORD_ABI, [operator]);
}

export function decodeSipaV1OperatorProfile(data: Hex): ResolverOperatorArg {
  const [operator] = decodeAbiParameters(SIPA_V1_OPERATOR_RECORD_ABI, data);
  return operator as ResolverOperatorArg;
}

export function encodeSetUserProfile(user: UserArg, profileId: Hex = SIPA_V1_PROFILE_ID): Hex {
  requireSipaV1Profile(profileId);
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'setUserProfile',
    args: [profileId, encodeSipaV1UserProfile(user)],
  });
}

export function encodeUpdateUserNameHash(nameHash: Hex, domainAuth: DomainAuthArg): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserNameHash',
    args: [nameHash, domainAuth],
  });
}

export function encodeActivateUserProfile(profileId: Hex): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'activateUserProfile',
    args: [profileId],
  });
}

export async function getUser(
  publicClient: PublicClient,
  accountRegistry: Address,
  userAddress: Address,
): Promise<UserArg> {
  const identity = await getUserIdentity(publicClient, accountRegistry, userAddress);
  if (identity.nameHash === zeroHash) {
    return {
      nameHash: zeroHash,
      profileId: identity.activeProfileId,
      l2Address: zeroHash,
      rollupVersion: 0n,
      publicKey: { x: 0n, y: 0n },
      resolverOperator: zeroAddress,
    };
  }
  if (identity.activeProfileId !== SIPA_V1_PROFILE_ID) {
    throw new Error(`unsupported resolution profile: ${identity.activeProfileId}`);
  }
  const record = (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'getUserProfileRecord',
    args: [userAddress, identity.activeProfileId],
  } as any)) as { revision: bigint; data: Hex };
  return {
    nameHash: identity.nameHash,
    profileId: identity.activeProfileId,
    ...decodeSipaV1UserProfile(record.data),
  };
}

export async function getUserIdentity(
  publicClient: PublicClient,
  accountRegistry: Address,
  userAddress: Address,
): Promise<UserIdentityArg> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'getUser',
    args: [userAddress],
  } as any)) as UserIdentityArg;
}

export async function readUserAddress(
  publicClient: PublicClient,
  accountRegistry: Address,
  nameHash: Hex,
): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'userByNameHash',
    args: [nameHash],
  } as any)) as Address;
}

export async function readResolverOperator(
  publicClient: PublicClient,
  accountRegistry: Address,
  resolverOperator: Address,
  profileId: Hex = SIPA_V1_PROFILE_ID,
): Promise<ResolverOperatorArg> {
  requireSipaV1Profile(profileId);
  const record = (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'getOperatorProfileRecord',
    args: [resolverOperator, profileId],
  } as any)) as { revision: bigint; data: Hex };
  if (record.revision === 0n) {
    return {
      publicKey: { x: 0n, y: 0n },
      l2Address: zeroHash,
      url: '',
      oxidePortal: zeroAddress,
      depositFeeStore: zeroAddress,
    };
  }
  return decodeSipaV1OperatorProfile(record.data);
}

export async function updateResolverOperator(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  resolverOperator: ResolverOperatorArg,
  profileId: Hex = SIPA_V1_PROFILE_ID,
): Promise<void> {
  requireSipaV1Profile(profileId);
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'setOperatorProfile',
    args: [profileId, encodeSipaV1OperatorProfile(resolverOperator)],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

export async function readDomainOwner(publicClient: PublicClient, accountRegistry: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'domainOwner',
    args: [],
  } as any)) as Address;
}

export async function readResolverRouter(publicClient: PublicClient, accountRegistry: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolverRouter',
    args: [],
  } as any)) as Address;
}

export async function updateDomainOwner(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  newDomainOwner: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'updateDomainOwner',
    args: [newDomainOwner],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

export async function updateRegistrationController(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  controller: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'updateRegistrationController',
    args: [controller],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

export async function registerUser(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  owner: Address,
  user: UserArg,
  domainAuth: DomainAuthArg,
): Promise<void> {
  const profileId = user.profileId ?? SIPA_V1_PROFILE_ID;
  requireSipaV1Profile(profileId);
  const recordData = encodeAbiParameters(USER_RECORD_ENVELOPE_ABI, [
    owner,
    user.nameHash,
    profileId,
    encodeSipaV1UserProfile(user),
  ]);
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'registerUser',
    args: [recordData, domainAuth],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}
