// TS surface of the disposable swap-on-withdraw feature: everything the clients and tests need lives in this one
// purgeable file (plus the gen_abis / artifacts entries and the one-line index export).
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';

import {
  type Address,
  type ContractFunctionArgs,
  type Hex,
  type PublicClient,
  type WalletClient,
  bytesToHex,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAbiItem,
  getAddress,
  hexToBigInt,
  hexToBytes,
  keccak256,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
} from 'viem';

import { SwapEscrowFactoryAbi, SwapEscrowFactoryBytecode, SwapExecutorAbi, SwapExecutorBytecode } from './artifacts.js';
import { deployContract } from './deploy/deploy_contract.js';
import { assertRecoveryCommitment, predictEscrowAddressLocally } from './escrow.js';

// Re-exported here (not from index.ts) so purging the feature stays a single-line index revert.
export { SwapExecutorAbi, SwapExecutorBytecode } from './artifacts.js';
export { SwapEscrowAbi, SwapEscrowBytecode, SwapEscrowFactoryAbi, SwapEscrowFactoryBytecode } from './artifacts.js';
export { MockUniversalRouterAbi, MockUniversalRouterBytecode } from './artifacts.js';
export { MockCurve3PoolAbi, MockCurve3PoolBytecode } from './artifacts.js';
export { MockUniswapV2PairAbi, MockUniswapV2PairBytecode, MockWETH9Abi, MockWETH9Bytecode } from './artifacts.js';

/**
 * Events of the swap escrow factory and escrows deployed before `EscrowBase` renamed them to `EscrowExecuted` and
 * `EscrowRecovered`. Read these for escrows from those factories, since the generated ABIs no longer decode them.
 */
export const LegacySwapEscrowEventsAbi = parseAbi([
  'event SwapEscrowExecuted(address indexed escrow, address tipRecipient)',
  'event SwapEscrowRecovered(address indexed token, address indexed target, uint256 amount)',
]);

/** The hardcoded routes of `SwapExecutor` and `SwapEscrow`: what the withdrawn DAI converts into on L1. */
export enum SwapRoute {
  USDC = 0,
  USDT = 1,
  ETH = 2,
  /** The DAI is paid without a swap. */
  DAI = 3,
}

/** Mirror of `SwapExecutor.MAX_DAI_FOR_GAS` and `SwapEscrow.MAX_DAI_FOR_GAS`: the most DAI that one swap withdrawal
 *  swaps to ETH for gas. */
export const MAX_DAI_FOR_GAS = 50n * 10n ** 18n;

/** The user payload of a withdrawal through the `SwapExecutor`. */
export interface SwapWithdrawalPayload {
  route: SwapRoute;
  /** Final L1 recipient of the swap output. */
  recipient: Address;
  /** DAI that the executor swaps to ETH for `recipient` before the route. Zero skips the swap. */
  daiForGas: bigint;
  /** The least ETH that the `daiForGas` swap must pay. Zero accepts any amount. */
  minEthForGas: bigint;
  /** `deriveRecoveryCommitment(recoverySalt, account)`. The account signs `withdrawInDai` if the swap cannot run. */
  recoveryCommitment: Hex;
  /** DAI that the executor pays to the tip recipient of the relayer payload. */
  relayerTip: bigint;
}

/**
 * The size of the packed user payload. `abi.encode` would take 192 bytes, and the finalization data of the withdrawal
 * would then not fit in one recovery chunk.
 */
export const SWAP_WITHDRAWAL_PAYLOAD_BYTES = 101;

const SWAP_WITHDRAWAL_PAYLOAD_TYPES = ['uint8', 'address', 'uint128', 'uint128', 'bytes32', 'uint128'] as const;
const MAX_UINT128 = (1n << 128n) - 1n;

/** Must match the decoding in `SwapExecutor._decodeUserPayload`: the fields packed at fixed offsets. */
export function encodeSwapWithdrawalPayload(payload: SwapWithdrawalPayload): Buffer {
  assertSwapWithdrawalPayload(payload);
  return Buffer.from(
    hexToBytes(
      encodePacked(SWAP_WITHDRAWAL_PAYLOAD_TYPES, [
        payload.route,
        payload.recipient,
        payload.daiForGas,
        payload.minEthForGas,
        payload.recoveryCommitment,
        payload.relayerTip,
      ]),
    ),
  );
}

export function decodeSwapWithdrawalPayload(payload: Buffer): SwapWithdrawalPayload {
  if (payload.length !== SWAP_WITHDRAWAL_PAYLOAD_BYTES) {
    throw new Error(`Swap withdrawal payload must contain exactly ${SWAP_WITHDRAWAL_PAYLOAD_BYTES} bytes.`);
  }
  const field = (start: number, end: number) => bytesToHex(payload.subarray(start, end));
  const decoded: SwapWithdrawalPayload = {
    route: payload[0],
    recipient: getAddress(field(1, 21)),
    daiForGas: hexToBigInt(field(21, 37)),
    minEthForGas: hexToBigInt(field(37, 53)),
    recoveryCommitment: field(53, 85),
    relayerTip: hexToBigInt(field(85, 101)),
  };
  assertSwapWithdrawalPayload(decoded);
  return decoded;
}

/** The shared executor relayer payload: the 20 bytes of the tip recipient address. */
export function encodeSwapRelayerPayload(payload: { tipRecipient: Address }): Buffer {
  return encodeExecutorRelayerPayload({ tipRecipient: EthAddress.fromString(payload.tipRecipient) });
}

function assertSwapWithdrawalPayload(payload: SwapWithdrawalPayload): void {
  if (!Object.values(SwapRoute).includes(payload.route)) {
    throw new Error(`Unknown swap route ${payload.route}.`);
  }
  if (payload.recipient.toLowerCase() === zeroAddress) {
    throw new Error('Swap withdrawal recipient must not be zero.');
  }
  for (const [name, value] of [
    ['daiForGas', payload.daiForGas],
    ['minEthForGas', payload.minEthForGas],
    ['relayerTip', payload.relayerTip],
  ] as const) {
    if (value < 0n || value > MAX_UINT128) {
      throw new Error(`Swap withdrawal ${name} (${value}) must fit in a uint128.`);
    }
  }
  assertRecoveryCommitment(payload.recoveryCommitment);
}

/**
 * The digest that the recovery account signs to let `withdrawInDai` finalize the withdrawal `withdrawalId` and pay its
 * DAI to `target`. The portal finalizes a withdrawal once, so a signature works only once.
 */
export function swapExecutorRecoveryDigest(
  executor: Address,
  chainId: bigint,
  withdrawalId: Hex,
  target: Address,
  deadline: bigint,
): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256, bytes32, address, uint256'), [
      executor,
      chainId,
      withdrawalId,
      target,
      deadline,
    ]),
  );
}

/** The `OxidePortal.withdraw` arguments that `withdrawInDai` passes to the portal. */
export type SwapExecutorWithdrawArgs = ContractFunctionArgs<typeof SwapExecutorAbi, 'nonpayable', 'withdrawInDai'>[0];

/** `SwapExecutor.withdrawInDai` calldata. Anybody can send it. */
export function encodeWithdrawInDai(args: {
  withdrawArgs: SwapExecutorWithdrawArgs;
  recoverySalt: Hex;
  account: Address;
  /**
   * ERC-1271 signature of {@link swapExecutorRecoveryDigest} if the account has code, else the EOA's `personal_sign`
   * of it.
   */
  signature: Hex;
  target: Address;
  deadline: bigint;
}): Hex {
  return encodeFunctionData({
    abi: SwapExecutorAbi,
    functionName: 'withdrawInDai',
    args: [args.withdrawArgs, args.recoverySalt, args.account, args.signature, args.target, args.deadline],
  });
}

export async function deploySwapExecutor(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: {
    portal: Address;
    /** The DAI that the executor pays to `feeBeneficiary` from each withdrawal. Refunds pay no fee. */
    fee: bigint;
    feeBeneficiary: Address;
    usdc: Address;
    usdt: Address;
    weth: Address;
    router: Address;
    threePool: Address;
    ethUsdFeed: Address;
    daiWethPair: Address;
  },
): Promise<Address> {
  return await deployContract(walletClient, publicClient, SwapExecutorAbi, SwapExecutorBytecode, [
    args.portal,
    args.fee,
    args.feeBeneficiary,
    args.usdc,
    args.usdt,
    args.weth,
    args.router,
    args.threePool,
    args.ethUsdFeed,
    args.daiWethPair,
  ]);
}

// TODO(OX-1991): Remove the escrow code below when old swap escrows no longer need recovery. New swap withdrawals go
// through the `SwapExecutor`.

/** Mirror of `SwapEscrow.Args` — the values a swap escrow's CREATE2 address commits to, in struct order. */
export interface SwapEscrowArgs {
  route: SwapRoute;
  recipient: Address;
  /**
   * DAI that the escrow swaps to ETH for `recipient` on the Uniswap V2 DAI/WETH pair. The route gets the rest. Zero
   * skips the swap. The escrow reverts if it is above {@link MAX_DAI_FOR_GAS}, above the escrow balance after
   * `relayerTip`, or above 0 on the ETH route.
   */
  daiForGas: bigint;
  /**
   * The least ETH that the `daiForGas` swap must pay. The escrow reverts if the pair pays less. Zero accepts any
   * amount.
   */
  minEthForGas: bigint;
  /**
   * `deriveRecoveryCommitment(recoverySalt, account)`. The account signs `recoverERC20` / `recoverETH` for funds the
   * route cannot deliver. The wallet-secret salt keeps the account hidden.
   */
  recoveryCommitment: Hex;
  relayerTip: bigint;
  /** Wallet randomness for per-withdrawal uniqueness/privacy. */
  nonce: Hex;
}

export function assertSwapEscrowArgs(args: SwapEscrowArgs): void {
  assertRecoveryCommitment(args.recoveryCommitment);
}

/** Must match `abi.encode(_args)` in `SwapEscrowFactory` exactly: it is the CREATE2 commitment. */
export function encodeSwapEscrowArgs(args: SwapEscrowArgs): Hex {
  assertSwapEscrowArgs(args);
  return encodeAbiParameters(getAbiItem({ abi: SwapEscrowFactoryAbi, name: 'predictEscrowAddress' }).inputs, [args]);
}

export async function predictSwapEscrowAddress(
  publicClient: Pick<PublicClient, 'readContract'>,
  factory: Address,
  args: SwapEscrowArgs,
): Promise<Address> {
  return (await publicClient.readContract({
    address: factory,
    abi: SwapEscrowFactoryAbi,
    functionName: 'predictEscrowAddress',
    args: [args],
  } as any)) as Address;
}

export function predictSwapEscrowAddressLocally(factory: Address, args: SwapEscrowArgs): Address {
  return predictEscrowAddressLocally(factory, encodeSwapEscrowArgs(args));
}

export function encodeSwapEscrowDeploy(args: SwapEscrowArgs): Hex {
  assertSwapEscrowArgs(args);
  return encodeFunctionData({ abi: SwapEscrowFactoryAbi, functionName: 'deployAndExecute', args: [args] });
}

/**
 * Mirror of `SwapEscrow.Args` of a factory from before `daiForGas`, such as the factory under the `swapEscrowFactory`
 * manifest key. An escrow from such a factory commits to this layout. To run its swap or to recover its funds, encode
 * this layout and call that factory.
 */
export interface LegacySwapEscrowArgs {
  route: SwapRoute;
  recipient: Address;
  recoveryCommitment: Hex;
  relayerTip: bigint;
  nonce: Hex;
}

/** The functions of a swap escrow factory that takes {@link LegacySwapEscrowArgs}. */
export const LegacySwapEscrowFactoryAbi = parseAbi([
  'struct Args { uint8 route; address recipient; bytes32 recoveryCommitment; uint256 relayerTip; bytes32 nonce; }',
  'function deployAndExecute(Args _args) returns (address escrow)',
  'function deploy(Args _args) returns (address escrow)',
  'function predictEscrowAddress(Args _args) view returns (address)',
]);

/** Must match `abi.encode(_args)` in a legacy `SwapEscrowFactory` exactly: it is the CREATE2 commitment. */
export function encodeLegacySwapEscrowArgs(args: LegacySwapEscrowArgs): Hex {
  assertRecoveryCommitment(args.recoveryCommitment);
  return encodeAbiParameters(getAbiItem({ abi: LegacySwapEscrowFactoryAbi, name: 'predictEscrowAddress' }).inputs, [
    args,
  ]);
}

export function predictLegacySwapEscrowAddressLocally(factory: Address, args: LegacySwapEscrowArgs): Address {
  return predictEscrowAddressLocally(factory, encodeLegacySwapEscrowArgs(args));
}

/** `deployAndExecute(args)` calldata for a legacy factory. */
export function encodeLegacySwapEscrowDeploy(args: LegacySwapEscrowArgs): Hex {
  assertRecoveryCommitment(args.recoveryCommitment);
  return encodeFunctionData({ abi: LegacySwapEscrowFactoryAbi, functionName: 'deployAndExecute', args: [args] });
}

export async function deploySwapEscrowFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  tokens: {
    dai: Address;
    usdc: Address;
    usdt: Address;
    weth: Address;
    router: Address;
    threePool: Address;
    ethUsdFeed: Address;
    daiWethPair: Address;
  },
): Promise<Address> {
  return await deployContract(walletClient, publicClient, SwapEscrowFactoryAbi, SwapEscrowFactoryBytecode, [
    tokens.dai,
    tokens.usdc,
    tokens.usdt,
    tokens.weth,
    tokens.router,
    tokens.threePool,
    tokens.ethUsdFeed,
    tokens.daiWethPair,
  ]);
}
