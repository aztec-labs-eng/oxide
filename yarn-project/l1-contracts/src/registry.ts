import {
  type Address,
  type Hex,
  type PublicClient,
  type TypedDataDefinition,
  type WalletClient,
  encodeFunctionData,
} from 'viem';

import { RegistryAbi } from './artifacts.js';

export type K1PointArg = { x: bigint; y: bigint };
export type UserArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  stealthPublicKey: K1PointArg;
  resolver: Address;
};
export type DomainAuthArg = {
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
};
export type ResolverSignupArg = {
  stealthPublicKey: K1PointArg;
  url: string;
  depositPool: Address;
  depositFeeStore: Address;
};
export type NameClaimTypedDataArgs = {
  chainId: bigint | number;
  registry: Address;
  nameHash: Hex;
  userAddress: Address;
  nonce: bigint;
  deadline: bigint;
};

const NAME_CLAIM_TYPES = {
  NameClaim: [
    { name: 'nameHash', type: 'bytes32' },
    { name: 'userAddress', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
export type NameClaimTypedData = TypedDataDefinition<typeof NAME_CLAIM_TYPES, 'NameClaim'>;

/// The domain owner signs this to authorize `userAddress` to claim `nameHash`.
export function buildNameClaimTypedData(args: NameClaimTypedDataArgs): NameClaimTypedData {
  return {
    domain: {
      name: 'Oxide Registry',
      version: '1',
      chainId: args.chainId,
      verifyingContract: args.registry,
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

// Calldata builders for the `msg.sender`-gated user functions. The caller is the user's account, so
// these are meant to be wrapped in an account `execute` / UserOp rather than sent directly.
export function encodeUserSignup(user: UserArg, domainAuth: DomainAuthArg): Hex {
  return encodeFunctionData({ abi: RegistryAbi, functionName: 'userSignup', args: [user, domainAuth] });
}

export function encodeUpdateUserL2Address(l2Address: Hex, rollupVersion: bigint): Hex {
  return encodeFunctionData({
    abi: RegistryAbi,
    functionName: 'updateUserL2Address',
    args: [l2Address, rollupVersion],
  });
}

export function encodeUpdateUserNameHash(nameHash: Hex, domainAuth: DomainAuthArg): Hex {
  return encodeFunctionData({ abi: RegistryAbi, functionName: 'updateUserNameHash', args: [nameHash, domainAuth] });
}

export function encodeUpdateUserStealthPublicKey(stealthPublicKey: K1PointArg): Hex {
  return encodeFunctionData({
    abi: RegistryAbi,
    functionName: 'updateUserStealthPublicKey',
    args: [stealthPublicKey],
  });
}

export function encodeUpdateUserResolver(resolver: Address): Hex {
  return encodeFunctionData({ abi: RegistryAbi, functionName: 'updateUserResolver', args: [resolver] });
}

export function encodeResolve(name: Hex, data: Hex): Hex {
  return encodeFunctionData({ abi: RegistryAbi, functionName: 'resolve', args: [name, data] });
}

export async function getUser(publicClient: PublicClient, registry: Address, userAddress: Address): Promise<UserArg> {
  return (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'getUser',
    args: [userAddress],
  } as any)) as UserArg;
}

export async function resolveName(publicClient: PublicClient, registry: Address, name: Hex, data: Hex): Promise<Hex> {
  return (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'resolve',
    args: [name, data],
  } as any)) as Hex;
}

export async function resolveWithProof(
  publicClient: PublicClient,
  registry: Address,
  response: Hex,
  extraData: Hex,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'resolveWithProof',
    args: [response, extraData],
  } as any)) as Hex;
}

// TODO(benesjan): rename to predictSIPA
export async function predictDepositAddress(
  publicClient: PublicClient,
  registry: Address,
  recipientHash: Hex,
  recoveryAddress: Address,
  rollupVersion: bigint,
  depositPool: Address,
  depositFeeStore: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'predictDepositAddress',
    args: [recipientHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore],
  } as any)) as Address;
}

export type RegistryUser = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  stealthPublicKey: K1PointArg;
  resolver: Address;
};
export type RegistryResolver = {
  stealthPublicKey: K1PointArg;
  url: string;
  depositPool: Address;
  depositFeeStore: Address;
};

/** `nameHash → userIdentifier`. Zero when the name is unregistered. */
export async function readUserIdentifier(publicClient: PublicClient, registry: Address, nameHash: Hex): Promise<Hex> {
  return (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'userIdentifiers',
    args: [nameHash],
  } as any)) as Hex;
}

export async function readUser(
  publicClient: PublicClient,
  registry: Address,
  userIdentifier: Hex,
): Promise<RegistryUser> {
  const [nameHash, l2Address, rollupVersion, stealthPublicKey, resolver] = (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'users',
    args: [userIdentifier],
  } as any)) as [Hex, Hex, bigint, K1PointArg, Address];
  return { nameHash, l2Address, rollupVersion, stealthPublicKey, resolver };
}

export async function readResolver(
  publicClient: PublicClient,
  registry: Address,
  resolver: Address,
): Promise<RegistryResolver> {
  const [stealthPublicKey, url, depositPool, depositFeeStore] = (await publicClient.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'resolvers',
    args: [resolver],
  } as any)) as [K1PointArg, string, Address, Address];
  return { stealthPublicKey, url, depositPool, depositFeeStore };
}

export async function resolverSignup(
  walletClient: WalletClient,
  publicClient: PublicClient,
  registry: Address,
  resolver: ResolverSignupArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'resolverSignup',
    args: [resolver],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Direct (non-account) signup. The Registry keys the record by `msg.sender`, so this registers
/// whatever address `walletClient` signs with. Production users sign up through their account via a
/// UserOp; this convenience path is for a wallet that is itself the identity.
export async function userSignup(
  walletClient: WalletClient,
  publicClient: PublicClient,
  registry: Address,
  user: UserArg,
  domainAuth: DomainAuthArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'userSignup',
    args: [user, domainAuth],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}
