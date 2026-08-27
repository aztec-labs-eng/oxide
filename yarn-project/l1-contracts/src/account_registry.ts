import {
  type Address,
  type Hex,
  type PublicClient,
  type TypedDataDefinition,
  type WalletClient,
  decodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiParameters,
  toHex,
} from 'viem';
import { namehash, packetToBytes } from 'viem/ens';

import { AccountRegistryAbi } from './artifacts.js';

export type K1PointArg = { x: bigint; y: bigint };
export type UserArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  publicKey: K1PointArg;
  resolverOperator: Address;
};
export type DomainAuthArg = {
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
};
export type ResolverOperatorSignupArg = {
  publicKey: K1PointArg;
  l2Address: Hex;
  url: string;
  depositPool: Address;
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
export function encodeUserSignup(user: UserArg, domainAuth: DomainAuthArg): Hex {
  return encodeFunctionData({ abi: AccountRegistryAbi as any, functionName: 'userSignup', args: [user, domainAuth] });
}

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

export function encodeResolve(name: Hex, data: Hex): Hex {
  return encodeFunctionData({ abi: AccountRegistryAbi as any, functionName: 'resolve', args: [name, data] });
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

/** Creation args that fix a SIPA's deterministic create2 address. The clone commits to `(implementation, intentHash)`
 *  plus the pool/version plumbing; `implementation` is the intent type (deposit, registration, ...). */
export interface SipaDeployArgs {
  implementation: Address;
  /** `keccak256(intentData)` — the single word the clone commits to. */
  intentHash: Hex;
  recoveryAddress: Address;
  rollupVersion: bigint;
  depositPool: Address;
  depositFeeStore: Address;
  resweepable: boolean;
}

export function encodeDeploySIPAContract(args: SipaDeployArgs): Hex {
  return encodeFunctionData({
    abi: AccountRegistryAbi,
    functionName: 'deploySIPAContract',
    args: [
      args.implementation,
      args.intentHash,
      args.recoveryAddress,
      args.rollupVersion,
      args.depositPool,
      args.depositFeeStore,
      args.resweepable,
    ],
  });
}

/** Low-level ENSIP-10 `resolve(name, data)` */
export async function callResolve(
  publicClient: PublicClient,
  accountRegistry: Address,
  name: Hex,
  data: Hex,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolve',
    args: [name, data],
  } as any)) as Hex;
}

/** The standard ENS `addr(node)` getter — the record `resolveName` wraps as the CCIP resolve payload. */
const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

/** CCIP-resolve `name` to a SIPA address */
export async function resolveName(
  publicClient: PublicClient,
  accountRegistry: Address,
  name: string,
): Promise<Address> {
  const data = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [namehash(name)] });
  const resolved = await callResolve(publicClient, accountRegistry, toHex(packetToBytes(name)), data);
  const [address] = decodeAbiParameters(parseAbiParameters('address'), resolved);
  return address;
}

export async function resolveWithProof(
  publicClient: PublicClient,
  accountRegistry: Address,
  response: Hex,
  extraData: Hex,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolveWithProof',
    args: [response, extraData],
  } as any)) as Hex;
}

export async function predictSIPA(
  publicClient: PublicClient,
  accountRegistry: Address,
  implementation: Address,
  intentHash: Hex,
  recoveryAddress: Address,
  rollupVersion: bigint,
  depositPool: Address,
  depositFeeStore: Address,
  resweepable: boolean,
): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'predictSIPA',
    args: [implementation, intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable],
  } as any)) as Address;
}

/** The deposit-intent SIPA implementation the AccountRegistry clones. Deployment-constant. */
export async function readDepositSIPAImplementation(
  publicClient: PublicClient,
  accountRegistry: Address,
): Promise<Address> {
  return (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'depositSIPAImplementation',
  } as any)) as Address;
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
): Promise<ResolverOperatorSignupArg> {
  const [publicKey, l2Address, url, depositPool, depositFeeStore] = (await publicClient.readContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolverOperators',
    args: [resolverOperator],
  } as any)) as [K1PointArg, Hex, string, Address, Address];
  return { publicKey, l2Address, url, depositPool, depositFeeStore };
}

export async function resolverOperatorSignup(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  resolverOperator: ResolverOperatorSignupArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'resolverOperatorSignup',
    args: [resolverOperator],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Set the caller's resolver-operator record `l2Address`
export async function updateResolverOperatorL2Address(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  l2Address: Hex,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'updateResolverOperatorL2Address',
    args: [l2Address],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Set the caller's resolver-operator record `url` — the EIP-3668 CCIP gateway template senders are sent to.
export async function updateResolverOperatorUrl(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  url: string,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'updateResolverOperatorURL',
    args: [url],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}

/// Re-point the caller's resolver-operator record at `depositPool`.
export async function updateResolverOperatorDepositPool(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  depositPool: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'updateResolverOperatorDepositPool',
    args: [depositPool],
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

/// Direct (non-account) signup. The AccountRegistry keys the record by `msg.sender`, so this registers
/// whatever address `walletClient` signs with. Production users sign up through their account via a
/// UserOp; this convenience path is for a wallet that is itself the identity.
export async function userSignup(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  user: UserArg,
  domainAuth: DomainAuthArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'userSignup',
    args: [user, domainAuth],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}
