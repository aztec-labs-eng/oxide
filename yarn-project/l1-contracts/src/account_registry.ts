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
export type G1PointArg = { x: bigint; y: bigint };
/** A BN254 G2 point in EIP-197 coefficient order: each Fp2 coordinate carries its imaginary part before its real
 *  part. */
export type G2PointArg = { xIm: bigint; xRe: bigint; yIm: bigint; yRe: bigint };
export type UserArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  publicKey: K1PointArg;
  /** "B2", pairs with the SIPA v2 shared-secret derivation; required and validated on-chain. */
  bn254Key: G2PointArg;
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
/** Both BN254 keys must carry one scalar (`e(A1, g2) = e(g1, A2)`, checked at every write). The v1 circuit's
 *  secp256k1 key is not part of this record; it lives on the v1 `Resolver` module (`updateOperatorPublicKey`). */
export type ResolverOperatorArg = {
  bn254KeyG1: G1PointArg;
  bn254KeyG2: G2PointArg;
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

export function encodeUpdateUserBn254Key(bn254Key: G2PointArg): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserBn254Key',
    args: [bn254Key],
  });
}

export function encodeUpdateUserResolverOperator(resolverOperator: Address): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserResolverOperator',
    args: [resolverOperator],
  });
}

/// `updateUserResolver` takes no module argument — the registry always refreshes the caller to `latestResolver`.
export function encodeUpdateUserResolver(): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi as any,
    functionName: 'updateUserResolver',
    args: [],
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
  const [bn254KeyG1, bn254KeyG2, l2Address, url, oxidePortal, depositFeeStore] = (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolverOperators',
    args: [resolverOperator],
  } as any)) as [G1PointArg, G2PointArg, Hex, string, Address, Address];
  return { bn254KeyG1, bn254KeyG2, l2Address, url, oxidePortal, depositFeeStore };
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

/// Current `AccountRegistry.latestResolver` — the resolution module stamped into new user records. The SDK's
/// resolution helpers (sipa_resolver.ts) take a module address, discovered here (or per user via
/// `getUser(...).resolver`) with one extra `eth_call`.
export async function readLatestResolver(publicClient: PublicClient, accountRegistry: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'latestResolver',
    args: [],
  } as any)) as Address;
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
