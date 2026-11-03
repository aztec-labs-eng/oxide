// TS surface of the experimental position escrow for the clients and the tests. Its ABIs come from the
// `@oxide/l1-contracts` generator targets, the experiment's hook in that package.
import { PositionEscrowFactoryAbi } from '@oxide/l1-contracts/abis/PositionEscrowFactory.js';
import { assertRecoveryCommitment, predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';

import { type Address, type Hex, type PublicClient, encodeAbiParameters, encodeFunctionData } from 'viem';

export { PositionEscrowAbi } from '@oxide/l1-contracts/abis/PositionEscrow.js';
export { PositionEscrowFactoryAbi } from '@oxide/l1-contracts/abis/PositionEscrowFactory.js';

/** `PositionEscrow`'s directions: which portal the escrow deposits into. */
export enum PositionDirection {
  /** Main's asset, converted and deposited into the vault, then the shares deposited into the position portal. */
  In = 0,
  /** Vault shares, redeemed and converted back, then deposited into Main's portal. */
  Out = 1,
}

/** `PositionEscrow`'s conversions between Main's asset and the vault's asset. A factory has one conversion. */
export enum PositionConversion {
  /** The vault's asset is Main's asset. */
  None = 0,
  /** Sky's DAI-USDS converter, one to one. */
  DaiUsds = 1,
  /** Not supported yet: a factory with this conversion cannot be deployed. */
  Psm = 2,
  /** Not supported yet: a factory with this conversion cannot be deployed. */
  UniswapV3 = 3,
}

/** The values of the `conversion` variable of a `position` feature. */
export const positionConversionNames = ['None', 'DaiUsds', 'Psm', 'UniswapV3'] as const;
export type PositionConversionName = (typeof positionConversionNames)[number];

/** The conversion that the `conversion` variable of a `position` feature names. */
export function parsePositionConversion(name: unknown): PositionConversion {
  if (typeof name !== 'string' || !(positionConversionNames as readonly string[]).includes(name)) {
    throw new Error(`unknown position conversion: ${String(name)}`);
  }
  return PositionConversion[name as PositionConversionName];
}

/** Mirror of `PositionEscrow.Args`: the values a position escrow's CREATE2 address commits to, in struct order. */
export interface PositionEscrowArgs {
  direction: PositionDirection;
  /** The secret hash of the deposit the escrow makes into the destination portal. */
  recipientCommitment: Hex;
  /** `deriveRecoveryCommitment(recoverySalt, account)`: the account signs recovery of funds the escrow cannot move. */
  recoveryCommitment: Hex;
  /** Paid in the funding asset: Main's asset for a move in, vault shares for a move out. */
  relayerTip: bigint;
  /** Wallet randomness for per-withdrawal uniqueness/privacy. */
  nonce: Hex;
}

export function assertPositionEscrowArgs(args: PositionEscrowArgs): void {
  if (args.direction !== PositionDirection.In && args.direction !== PositionDirection.Out) {
    throw new Error(`unknown position direction: ${String(args.direction)}`);
  }
  assertRecoveryCommitment(args.recoveryCommitment);
}

/**
 * The token that funds the escrow and pays its tip, the token `PositionEscrowFactory.fundingAsset` returns: Main's
 * asset for a move in, the vault shares for a move out.
 */
export function positionEscrowFundingAsset<T>(direction: PositionDirection, assets: { mainAsset: T; vault: T }): T {
  return direction === PositionDirection.In ? assets.mainAsset : assets.vault;
}

/** Must match `abi.encode(_args)` in `PositionEscrowFactory` exactly: it is the CREATE2 commitment. */
export function encodePositionEscrowArgs(args: PositionEscrowArgs): Hex {
  assertPositionEscrowArgs(args);
  return encodeAbiParameters(
    [{ type: 'uint8' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }],
    [args.direction, args.recipientCommitment, args.recoveryCommitment, args.relayerTip, args.nonce],
  );
}

export async function predictPositionEscrowAddress(
  publicClient: PublicClient,
  factory: Address,
  args: PositionEscrowArgs,
): Promise<Address> {
  return (await publicClient.readContract({
    address: factory,
    abi: PositionEscrowFactoryAbi,
    functionName: 'predictEscrowAddress',
    args: [args],
  } as any)) as Address;
}

export function predictPositionEscrowAddressLocally(factory: Address, args: PositionEscrowArgs): Address {
  return predictEscrowAddressLocally(factory, encodePositionEscrowArgs(args));
}

/** `deployAndExecute`: deploys the escrow and runs its direction. */
export function encodePositionEscrowDeploy(args: PositionEscrowArgs): Hex {
  assertPositionEscrowArgs(args);
  return encodeFunctionData({ abi: PositionEscrowFactoryAbi, functionName: 'deployAndExecute', args: [args] });
}
