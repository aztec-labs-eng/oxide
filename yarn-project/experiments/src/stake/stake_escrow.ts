// TS surface of the experimental stake-on-withdraw escrow for the clients and the tests. Its ABIs come from the
// `@oxide/l1-contracts` generator targets, the experiment's hook in that package.
import { StakeEscrowFactoryAbi } from '@oxide/l1-contracts/abis/StakeEscrowFactory.js';
import { assertRecoveryCommitment, predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';

import { type Address, type Hex, type PublicClient, encodeAbiParameters, encodeFunctionData, isAddress } from 'viem';

export { StakeEscrowAbi } from '@oxide/l1-contracts/abis/StakeEscrow.js';
export { StakeEscrowFactoryAbi } from '@oxide/l1-contracts/abis/StakeEscrowFactory.js';
export { FixedRateSwapperAbi } from '@oxide/l1-contracts/abis/FixedRateSwapper.js';
export { FixedRatePriceOracleAbi } from '@oxide/l1-contracts/abis/FixedRatePriceOracle.js';

/** What a stake escrow does with what it holds. */
export enum StakeEscrowRoute {
  /** Swap the escrow's DAI to the vault asset and deposit it for `receiver`. */
  STAKE = 0,
  /**
   * Redeem the escrow's shares, sell the asset for DAI and deposit the DAI into the portal for `recipientCommitment`.
   * Runs through `runWithUserOp`, in the transaction where the staking account `receiver` moves the shares in.
   */
  UNSTAKE = 1,
  /**
   * Sell the asset that an exit queue paid in, at most the factory's slippage below the price oracle, pay a tip of
   * cost plus margin up to `relayerTip`, and deposit the DAI for `recipientCommitment`. Anyone can run it.
   */
  FINISH = 2,
  /**
   * Pay `relayerTip` for one call of the staking account `receiver`, and deposit the rest of the DAI for
   * `recipientCommitment`. Runs only through `runWithUserOp`.
   */
  PAID_CALL = 3,
}

const ZERO_BYTES32: Hex = `0x${'0'.repeat(64)}`;
const ZERO_ADDRESS: Address = `0x${'0'.repeat(40)}`;

/** Mirror of `StakeEscrow.Args`: the values a stake escrow's CREATE2 address commits to, in struct order. */
export interface StakeEscrowArgs {
  route: StakeEscrowRoute;
  /** STAKE: the account the vault mints shares to. UNSTAKE, PAID_CALL: the staking account. FINISH: zero. */
  receiver: Address;
  /** UNSTAKE, FINISH, PAID_CALL: the portal deposit's recipient commitment. STAKE: zero. */
  recipientCommitment: Hex;
  /** STAKE: the least vault shares. UNSTAKE: the least DAI deposited into the portal. FINISH, PAID_CALL: zero. */
  minOut: bigint;
  /** `deriveRecoveryCommitment(recoverySalt, account)`. The account signs `recoverERC20` for funds the escrow holds. */
  recoveryCommitment: Hex;
  /** STAKE, UNSTAKE, PAID_CALL: the tip. FINISH: the largest tip; the escrow pays cost plus margin up to it. */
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
  } else if (
    args.route === StakeEscrowRoute.UNSTAKE ||
    args.route === StakeEscrowRoute.FINISH ||
    args.route === StakeEscrowRoute.PAID_CALL
  ) {
    if (BigInt(args.recipientCommitment) === 0n) {
      throw new Error('an unstake, finish or paid-call escrow needs a nonzero recipientCommitment');
    }
    if (args.route === StakeEscrowRoute.FINISH) {
      if (BigInt(args.receiver) !== 0n) {
        throw new Error('a finish escrow takes no receiver');
      }
    } else if (!isAddress(args.receiver) || BigInt(args.receiver) === 0n) {
      throw new Error('an unstake or paid-call escrow needs the staking account as receiver');
    }
    if (args.route !== StakeEscrowRoute.UNSTAKE && args.minOut !== 0n) {
      throw new Error('a finish or paid-call escrow takes no minOut');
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

/**
 * Args for an unstake escrow that deposits `minDai` or more into the portal for `recipientCommitment`. `receiver` is
 * the staking account: only a UserOp of that account can run the escrow.
 */
export function unstakeEscrowArgs(
  args: Pick<StakeEscrowArgs, 'receiver' | 'recipientCommitment' | 'recoveryCommitment' | 'relayerTip' | 'nonce'> & {
    minDai: bigint;
  },
): StakeEscrowArgs {
  return {
    route: StakeEscrowRoute.UNSTAKE,
    receiver: args.receiver,
    recipientCommitment: args.recipientCommitment,
    minOut: args.minDai,
    recoveryCommitment: args.recoveryCommitment,
    relayerTip: args.relayerTip,
    nonce: args.nonce,
  };
}

/** Args for a finish escrow: an exit queue request's receiver, which anyone can run once the queue pays it. */
export function finishEscrowArgs(
  args: Pick<StakeEscrowArgs, 'recipientCommitment' | 'recoveryCommitment' | 'nonce'> & { maxTip: bigint },
): StakeEscrowArgs {
  return {
    route: StakeEscrowRoute.FINISH,
    receiver: ZERO_ADDRESS,
    recipientCommitment: args.recipientCommitment,
    minOut: 0n,
    recoveryCommitment: args.recoveryCommitment,
    relayerTip: args.maxTip,
    nonce: args.nonce,
  };
}

/** Args for a paid-call escrow: DAI that pays the tip for one UserOp of the staking account `receiver`. */
export function paidCallEscrowArgs(
  args: Pick<StakeEscrowArgs, 'receiver' | 'recipientCommitment' | 'recoveryCommitment' | 'relayerTip' | 'nonce'>,
): StakeEscrowArgs {
  return {
    route: StakeEscrowRoute.PAID_CALL,
    receiver: args.receiver,
    recipientCommitment: args.recipientCommitment,
    minOut: 0n,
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
  if (args.route === StakeEscrowRoute.PAID_CALL) {
    throw new Error('a paid-call escrow runs only through runWithUserOp');
  }
  return encodeFunctionData({ abi: StakeEscrowFactoryAbi, functionName: 'deployAndExecute', args: [args] });
}

/** ERC-4337 v0.8 packed UserOperation, as `StakeEscrowFactory.runWithUserOp` takes it. */
export interface PackedUserOperation {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
}

/**
 * Calldata that runs the staking account's UserOp `op` and then the escrow for `args`, in one transaction. The UserOp
 * must call `confirmLeg(escrow)`, else everything reverts.
 */
export function encodeRunWithUserOp(op: PackedUserOperation, args: StakeEscrowArgs): Hex {
  assertStakeEscrowArgs(args);
  if (args.route !== StakeEscrowRoute.UNSTAKE && args.route !== StakeEscrowRoute.PAID_CALL) {
    throw new Error('only an unstake or paid-call escrow runs with a UserOp');
  }
  if (op.sender.toLowerCase() !== args.receiver.toLowerCase()) {
    throw new Error(`the UserOp sender ${op.sender} is not the escrow's staking account ${args.receiver}`);
  }
  return encodeFunctionData({ abi: StakeEscrowFactoryAbi, functionName: 'runWithUserOp', args: [op, args] });
}

/** The call a UserOp makes to bind itself to `escrow`. */
export function encodeConfirmLeg(escrow: Address): Hex {
  return encodeFunctionData({ abi: StakeEscrowFactoryAbi, functionName: 'confirmLeg', args: [escrow] });
}

/** The call that publishes a finish escrow's args, so that anyone can run it once the exit queue pays it. */
export function encodeRegisterFinish(args: StakeEscrowArgs): Hex {
  assertStakeEscrowArgs(args);
  if (args.route !== StakeEscrowRoute.FINISH) {
    throw new Error('only a finish escrow is registered');
  }
  return encodeFunctionData({ abi: StakeEscrowFactoryAbi, functionName: 'registerFinish', args: [args] });
}
