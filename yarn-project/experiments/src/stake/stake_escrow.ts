// TS surface of the experimental stake-on-withdraw escrow for the clients and the tests. Its ABIs come from the
// `@oxide/l1-contracts` generator targets, the experiment's hook in that package.
import { StakeEscrowFactoryAbi } from '@oxide/l1-contracts/abis/StakeEscrowFactory.js';
import { assertRecoveryCommitment, predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';

import { type Address, type Hex, type PublicClient, encodeAbiParameters, encodeFunctionData, isAddress } from 'viem';

export { StakeEscrowAbi } from '@oxide/l1-contracts/abis/StakeEscrow.js';
export { StakeEscrowFactoryAbi } from '@oxide/l1-contracts/abis/StakeEscrowFactory.js';
export { FixedRateSwapperAbi } from '@oxide/l1-contracts/abis/FixedRateSwapper.js';

/** What a stake escrow does with what it holds. */
export enum StakeEscrowRoute {
  /** Swap the escrow's DAI to the vault asset and deposit it for `receiver`. */
  STAKE = 0,
  /** Redeem the escrow's shares, sell the asset for DAI and deposit the DAI into the portal for `recipientCommitment`. */
  UNSTAKE = 1,
}

const ZERO_BYTES32: Hex = `0x${'0'.repeat(64)}`;
const ZERO_ADDRESS: Address = `0x${'0'.repeat(40)}`;

/** Mirror of `StakeEscrow.Args`: the values a stake escrow's CREATE2 address commits to, in struct order. */
export interface StakeEscrowArgs {
  route: StakeEscrowRoute;
  /** STAKE: the account the vault mints shares to. UNSTAKE: the zero address. */
  receiver: Address;
  /** UNSTAKE: the portal deposit's recipient commitment. STAKE: zero. */
  recipientCommitment: Hex;
  /** STAKE: the least vault shares. UNSTAKE: the least DAI deposited into the portal. */
  minOut: bigint;
  /** `deriveRecoveryCommitment(recoverySalt, account)`. The account signs `recoverERC20` for funds the escrow holds. */
  recoveryCommitment: Hex;
  relayerTip: bigint;
  /** Wallet randomness for per-escrow uniqueness and privacy. */
  nonce: Hex;
}

export function assertStakeEscrowArgs(args: StakeEscrowArgs): void {
  assertRecoveryCommitment(args.recoveryCommitment);
  if (args.minOut < 0n || args.relayerTip < 0n) {
    throw new Error('minOut and relayerTip must not be negative');
  }
  if (args.route === StakeEscrowRoute.STAKE) {
    if (!isAddress(args.receiver) || BigInt(args.receiver) === 0n) {
      throw new Error('a stake escrow needs a nonzero receiver');
    }
    if (BigInt(args.recipientCommitment) !== 0n) {
      throw new Error('a stake escrow takes no recipientCommitment');
    }
  } else if (args.route === StakeEscrowRoute.UNSTAKE) {
    if (BigInt(args.recipientCommitment) === 0n) {
      throw new Error('an unstake escrow needs a nonzero recipientCommitment');
    }
    if (BigInt(args.receiver) !== 0n) {
      throw new Error('an unstake escrow takes no receiver');
    }
  } else {
    throw new Error(`unknown stake escrow route ${String(args.route)}`);
  }
}

/** Args for a stake escrow that mints `minShares` or more vault shares to `receiver`. */
export function stakeEscrowArgs(
  args: Pick<StakeEscrowArgs, 'receiver' | 'recoveryCommitment' | 'relayerTip' | 'nonce'> & { minShares: bigint },
): StakeEscrowArgs {
  return {
    route: StakeEscrowRoute.STAKE,
    receiver: args.receiver,
    recipientCommitment: ZERO_BYTES32,
    minOut: args.minShares,
    recoveryCommitment: args.recoveryCommitment,
    relayerTip: args.relayerTip,
    nonce: args.nonce,
  };
}

/** Args for an unstake escrow that deposits `minDai` or more into the portal for `recipientCommitment`. */
export function unstakeEscrowArgs(
  args: Pick<StakeEscrowArgs, 'recipientCommitment' | 'recoveryCommitment' | 'relayerTip' | 'nonce'> & {
    minDai: bigint;
  },
): StakeEscrowArgs {
  return {
    route: StakeEscrowRoute.UNSTAKE,
    receiver: ZERO_ADDRESS,
    recipientCommitment: args.recipientCommitment,
    minOut: args.minDai,
    recoveryCommitment: args.recoveryCommitment,
    relayerTip: args.relayerTip,
    nonce: args.nonce,
  };
}

/** Must match `abi.encode(_args)` in `StakeEscrowFactory` exactly: it is the CREATE2 commitment. */
export function encodeStakeEscrowArgs(args: StakeEscrowArgs): Hex {
  assertStakeEscrowArgs(args);
  return encodeAbiParameters(
    [
      { type: 'uint8' },
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'bytes32' },
    ],
    [
      args.route,
      args.receiver,
      args.recipientCommitment,
      args.minOut,
      args.recoveryCommitment,
      args.relayerTip,
      args.nonce,
    ],
  );
}

export function predictStakeEscrowAddressLocally(factory: Address, args: StakeEscrowArgs): Address {
  return predictEscrowAddressLocally(factory, encodeStakeEscrowArgs(args));
}

export async function predictStakeEscrowAddress(
  publicClient: Pick<PublicClient, 'readContract'>,
  factory: Address,
  args: StakeEscrowArgs,
): Promise<Address> {
  return (await publicClient.readContract({
    address: factory,
    abi: StakeEscrowFactoryAbi,
    functionName: 'predictEscrowAddress',
    args: [args],
  } as any)) as Address;
}

export function encodeStakeEscrowDeploy(args: StakeEscrowArgs): Hex {
  assertStakeEscrowArgs(args);
  return encodeFunctionData({ abi: StakeEscrowFactoryAbi, functionName: 'deployAndExecute', args: [args] });
}
