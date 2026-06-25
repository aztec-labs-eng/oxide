import {
  type Address,
  type Hex,
  type PublicClient,
  type TypedDataDefinition,
  type WalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbiParameters,
  toFunctionSelector,
} from 'viem';

import { RegistryAbi } from './artifacts.js';

export type K1PointArg = { x: bigint; y: bigint };
export type R1PointArg = { x: bigint; y: bigint };
export type AuthKeyArg = { key: R1PointArg; metadata: Hex };
export type UserArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  stealthPublicKey: K1PointArg;
  authKeys: AuthKeyArg[];
  resolver: Address;
};
export type WebAuthnAuthArg = {
  r: Hex;
  s: Hex;
  challengeIndex: bigint;
  typeIndex: bigint;
  authenticatorData: Hex;
  clientDataJSON: string;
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
export type UserSignupChallengeArgs = {
  chainId: bigint | number;
  registry: Address;
  userIdentifier: Hex;
  user: UserArg;
  deadline: bigint;
};
export type NameClaimTypedDataArgs = {
  chainId: bigint | number;
  registry: Address;
  nameHash: Hex;
  key: R1PointArg;
  nonce: bigint;
  deadline: bigint;
};

const NAME_CLAIM_TYPES = {
  NameClaim: [
    { name: 'nameHash', type: 'bytes32' },
    { name: 'keyX', type: 'uint256' },
    { name: 'keyY', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
export type NameClaimTypedData = TypedDataDefinition<typeof NAME_CLAIM_TYPES, 'NameClaim'>;

const USER_SIGNUP_SELECTOR = toFunctionSelector(
  'userSignup(bytes32,(bytes32,bytes32,uint256,(uint256,uint256),((uint256,uint256),bytes)[],address),uint256,(bytes32,bytes32,uint256,uint256,bytes,string),(uint256,uint256,bytes))',
);
const USER_SIGNUP_CHALLENGE_PARAMETERS = parseAbiParameters(
  'uint256,address,bytes4,bytes32,(bytes32 nameHash,bytes32 l2Address,uint256 rollupVersion,(uint256 x,uint256 y) stealthPublicKey,((uint256 x,uint256 y) key,bytes metadata)[] authKeys,address resolver),uint256',
);

export function computeUserSignupChallenge(args: UserSignupChallengeArgs): Hex {
  return keccak256(
    encodeAbiParameters(USER_SIGNUP_CHALLENGE_PARAMETERS, [
      BigInt(args.chainId),
      args.registry,
      USER_SIGNUP_SELECTOR,
      args.userIdentifier,
      args.user,
      args.deadline,
    ]),
  );
}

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
      keyX: args.key.x,
      keyY: args.key.y,
      nonce: args.nonce,
      deadline: args.deadline,
    },
  };
}

export function encodeResolve(name: Hex, data: Hex): Hex {
  return encodeFunctionData({ abi: RegistryAbi, functionName: 'resolve', args: [name, data] });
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
  await writeRegistryAndWait(walletClient, publicClient, registry, 'resolverSignup', [resolver]);
}

export async function userSignup(
  walletClient: WalletClient,
  publicClient: PublicClient,
  registry: Address,
  userIdentifier: Hex,
  user: UserArg,
  deadline: bigint,
  auth: WebAuthnAuthArg,
  domainAuth: DomainAuthArg,
): Promise<void> {
  await writeRegistryAndWait(walletClient, publicClient, registry, 'userSignup', [
    userIdentifier,
    user,
    deadline,
    auth,
    domainAuth,
  ]);
}

async function writeRegistryAndWait(
  walletClient: WalletClient,
  publicClient: PublicClient,
  registry: Address,
  functionName: 'resolverSignup' | 'userSignup',
  args: readonly unknown[],
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: registry,
    abi: RegistryAbi,
    functionName,
    args,
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}
