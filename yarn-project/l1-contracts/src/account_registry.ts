import {
  type Address,
  type Hex,
  type PublicClient,
  type TypedDataDefinition,
  type WalletClient,
  encodeFunctionData,
} from 'viem';

import { AccountRegistryAbi } from './artifacts.js';
// `intent.js` imports only types from this module, so this value import does not create a runtime cycle.
import { encodeUserRecord } from './intent.js';

export type K1PointArg = { x: bigint; y: bigint };
export type UserArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  publicKey: K1PointArg;
  /** Which gateway operator serves this user (keys the ResolverOperator record). */
  resolverOperator: Address;
  /** Which resolution module resolves this user; ignored at registration (leave zero) — the registry stamps the
   *  latest module. */
  resolver: Address;
};
export type DomainAuthArg = {
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
};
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

// Calldata builders for the `msg.sender`-gated user functions. The caller is the user's account, so
// these are meant to be wrapped in an account `execute` / UserOp rather than sent directly.
export function encodeUpdateUserL2Address(l2Address: Hex, rollupVersion: bigint): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserL2Address',
    args: [l2Address, rollupVersion],
  });
}

export function encodeUpdateUserNameHash(nameHash: Hex, domainAuth: DomainAuthArg): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserNameHash',
    args: [nameHash, domainAuth],
  });
}

export function encodeUpdateUserPublicKey(publicKey: K1PointArg): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserPublicKey',
    args: [publicKey],
  });
}

export function encodeUpdateUserResolverOperator(resolverOperator: Address): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserResolverOperator',
    args: [resolverOperator],
  });
}

export function encodeUpdateUserSIPAResolver(sipaResolver: Address): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserSIPAResolver',
    args: [sipaResolver],
  });
}

export async function getUser(
  publicClient: PublicClient,
  accountRegistry: Address,
  userAddress: Address,
): Promise<UserArg> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi as any,
    functionName: 'getUser',
    args: [userAddress],
  } as any)) as UserArg;
}

/** `nameHash → account address`. Zero when the name is unregistered. */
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
): Promise<ResolverOperatorArg> {
  const [publicKey, l2Address, url, oxidePortal, depositFeeStore] = (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolverOperators',
    args: [resolverOperator],
  } as any)) as [K1PointArg, Hex, string, Address, Address];
  return { publicKey, l2Address, url, oxidePortal, depositFeeStore };
}

/// Create or replace the caller's resolver-operator record — an upsert keyed by msg.sender. Discovery is via
/// `ResolverOperatorUpdated` events; the registry keeps no operator enumeration.
export async function updateResolverOperator(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  resolverOperator: ResolverOperatorArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'updateResolverOperator',
    args: [resolverOperator],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Current `AccountRegistry.domainOwner` — the EOA whose EIP-712 signature authorizes name claims.
export async function readDomainOwner(publicClient: PublicClient, accountRegistry: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'domainOwner',
    args: [],
  } as any)) as Address;
}

/// Current `AccountRegistry.defaultSIPAResolver` — the resolution module stamped into new user records. The SDK's
/// resolution helpers (sipa_resolver.ts) take a module address, discovered here (or per user via
/// `getUser(...).sipaResolver`) with one extra `eth_call`.
export async function readDefaultSipaResolver(publicClient: PublicClient, accountRegistry: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'defaultSIPAResolver',
    args: [],
  } as any)) as Address;
}

/// Whether `sipaResolver` is in the registry's append-only module list. Membership is never revoked, so a
/// positive result may be cached indefinitely.
export async function readIsSipaResolver(
  publicClient: PublicClient,
  accountRegistry: Address,
  sipaResolver: Address,
): Promise<boolean> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'isSIPAResolver',
    args: [sipaResolver],
  } as any)) as boolean;
}

/// Move the default to an already-listed module (rollback without delisting); `walletClient` must sign as the
/// domain owner.
export async function setDefaultSipaResolver(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  sipaResolver: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'setDefaultSIPAResolver',
    args: [sipaResolver],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Hand `AccountRegistry.domainOwner` to `newDomainOwner`; `walletClient` must sign as the current one.
export async function transferDomainOwnership(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  newDomainOwner: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'transferDomainOwnership',
    args: [newDomainOwner],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Bless `controller` as the registry's `registrationController` — the only caller `registerUser` accepts;
/// `walletClient` must sign as the registry's `Ownable` owner.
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

/// Create `owner`'s user record through the registry's single record-creation path. Production registrations are
/// driven by the RegistrationController on a funded registration SIPA; this direct call only works when
/// `walletClient` signs as the blessed `registrationController` (e.g. a test stand-in).
export async function registerUser(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  owner: Address,
  user: UserArg,
  domainAuth: DomainAuthArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'registerUser',
    args: [encodeUserRecord(owner, user), domainAuth],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}
