import {
  type Address,
  type Hex,
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBytes,
  keccak256,
  maxUint256,
  numberToHex,
  parseAbiParameters,
  zeroAddress,
} from 'viem';

import {
  CurveAdapterAbi,
  MakerPsmAdapterAbi,
  MultiStepExecutorAbi,
  UniswapV3AdapterAbi,
  WethAdapterAbi,
} from './artifacts.js';
import { assertRecoveryCommitment } from './escrow.js';
import type { PortalWithdrawArgs } from './oxide_portal.js';

export { MultiStepExecutorAbi, MultiStepExecutorBytecode } from './artifacts.js';
export { CurveAdapterAbi, CurveAdapterBytecode, MakerPsmAdapterAbi, MakerPsmAdapterBytecode } from './artifacts.js';
export { UniswapV3AdapterAbi, UniswapV3AdapterBytecode, WethAdapterAbi, WethAdapterBytecode } from './artifacts.js';

/** The amount of a transfer or an adapter call that means all the balance: `type(uint256).max`. */
export const ALL_BALANCE = maxUint256;

/** Mirror of `MultiStepExecutor.Transfer`. */
export interface MultiStepTransfer {
  /** {@link ALL_BALANCE} only on the last transfer, which gets the remainder. */
  amount: bigint;
  recipient: Address;
}

/** Mirror of `MultiStepExecutor.Step`: a call that the executor makes after the transfers. */
export interface MultiStepCall {
  target: Address;
  data: Hex;
}

/** Mirror of `MultiStepExecutor.UserPayload`. */
export interface MultiStepPayload {
  /** The amount of the asset that the executor pays to the tip recipient of the relayer payload. */
  relayerTip: bigint;
  /** `deriveRecoveryCommitment(recoverySalt, account)`. The account signs `recover` if the calls cannot run. */
  recoveryCommitment: Hex;
  transfers: MultiStepTransfer[];
  steps: MultiStepCall[];
}

const MULTI_STEP_PAYLOAD_PARAMETERS = parseAbiParameters(
  '(uint256 relayerTip, bytes32 recoveryCommitment, (uint256 amount, address recipient)[] transfers, (address target, bytes data)[] steps)',
);

/** Must match `abi.decode(_userPayload, (UserPayload))` in `MultiStepExecutor`. */
export function encodeMultiStepPayload(payload: MultiStepPayload): Buffer {
  assertMultiStepPayload(payload);
  return Buffer.from(hexToBytes(encodeAbiParameters(MULTI_STEP_PAYLOAD_PARAMETERS, [payload])));
}

export function decodeMultiStepPayload(payload: Buffer): MultiStepPayload {
  const [decoded] = decodeAbiParameters(MULTI_STEP_PAYLOAD_PARAMETERS, `0x${payload.toString('hex')}`);
  const result: MultiStepPayload = {
    relayerTip: decoded.relayerTip,
    recoveryCommitment: decoded.recoveryCommitment,
    transfers: decoded.transfers.map(t => ({ amount: t.amount, recipient: t.recipient })),
    steps: decoded.steps.map(s => ({ target: s.target, data: s.data })),
  };
  if (!encodeMultiStepPayload(result).equals(payload)) {
    throw new Error('Multi-step payload is not in canonical ABI encoding.');
  }
  return result;
}

/** Throws on a payload that makes `MultiStepExecutor` revert for any amount. */
function assertMultiStepPayload(payload: MultiStepPayload): void {
  assertRecoveryCommitment(payload.recoveryCommitment);
  if (payload.transfers.length === 0) {
    throw new Error('Multi-step payload must contain at least one transfer.');
  }
  payload.transfers.forEach((transfer, i) => {
    if (transfer.recipient.toLowerCase() === zeroAddress) {
      throw new Error(`Multi-step transfer ${i} recipient must not be zero.`);
    }
    const isLast = i === payload.transfers.length - 1;
    if (isLast !== (transfer.amount === ALL_BALANCE)) {
      throw new Error('The last multi-step transfer must send ALL_BALANCE, and no other transfer may.');
    }
  });
}

/**
 * The sum of the relayer tip and the fixed transfers of `payload`. The executor reverts if this is more than the amount
 * that it keeps after its fee.
 */
export function multiStepFixedSpend(payload: Pick<MultiStepPayload, 'relayerTip' | 'transfers'>): bigint {
  return payload.transfers.slice(0, -1).reduce((sum, t) => sum + t.amount, payload.relayerTip);
}

/**
 * The digest that the recovery account signs to let `recover` finalize the withdrawal `withdrawalId` and pay its asset
 * to `recipient`. The portal finalizes a withdrawal once, so a signature works only once.
 */
export function multiStepRecoveryDigest(
  executor: Address,
  chainId: bigint,
  withdrawalId: Hex,
  recipient: Address,
  deadline: bigint,
): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256, bytes32, address, uint256'), [
      executor,
      chainId,
      withdrawalId,
      recipient,
      deadline,
    ]),
  );
}

/** `MultiStepExecutor.recover` calldata. Anybody can send it. */
export function encodeMultiStepRecover(args: {
  withdrawArgs: PortalWithdrawArgs;
  recoverySalt: Hex;
  account: Address;
  /** ERC-1271 signature of {@link multiStepRecoveryDigest} if the account has code, else the EOA's `personal_sign` of it. */
  signature: Hex;
  recipient: Address;
  deadline: bigint;
}): Hex {
  return encodeFunctionData({
    abi: MultiStepExecutorAbi,
    functionName: 'recover',
    args: [args.withdrawArgs, args.recoverySalt, args.account, args.signature, args.recipient, args.deadline],
  });
}

/** A Uniswap V3 path: `tokens[0]`, `fees[0]`, `tokens[1]`, and so on. */
export function uniswapV3Path(tokens: Address[], fees: number[]): Hex {
  if (tokens.length !== fees.length + 1) {
    throw new Error('A Uniswap V3 path must have one token more than it has fees.');
  }
  return concatHex(
    tokens.flatMap((token, i) => (i < fees.length ? [token, numberToHex(fees[i], { size: 3 })] : [token])),
  );
}

/** `CurveAdapter.curveExchange`: swaps coin `i` of `pool` to coin `j` and sends the output to `recipient`. */
export function curveExchangeCall(
  adapter: Address,
  args: { pool: Address; i: bigint; j: bigint; amountIn: bigint; minOut: bigint; recipient: Address },
): MultiStepCall {
  return {
    target: adapter,
    data: encodeFunctionData({
      abi: CurveAdapterAbi,
      functionName: 'curveExchange',
      args: [args.pool, args.i, args.j, args.amountIn, args.minOut, args.recipient],
    }),
  };
}

/** `MakerPsmAdapter.psmBuyGem`: swaps DAI to the gem of `psm` and sends the gem to `recipient`. */
export function psmBuyGemCall(
  adapter: Address,
  args: { psm: Address; amountIn: bigint; minOut: bigint; recipient: Address },
): MultiStepCall {
  return {
    target: adapter,
    data: encodeFunctionData({
      abi: MakerPsmAdapterAbi,
      functionName: 'psmBuyGem',
      args: [args.psm, args.amountIn, args.minOut, args.recipient],
    }),
  };
}

/** `UniswapV3Adapter.uniswapV3ExactIn`: swaps along `path` and sends the output to `recipient`. */
export function uniswapV3ExactInCall(
  adapter: Address,
  args: { path: Hex; amountIn: bigint; minOut: bigint; recipient: Address },
): MultiStepCall {
  return {
    target: adapter,
    data: encodeFunctionData({
      abi: UniswapV3AdapterAbi,
      functionName: 'uniswapV3ExactIn',
      args: [args.path, args.amountIn, args.minOut, args.recipient],
    }),
  };
}

/** `WethAdapter.unwrapWeth`: unwraps WETH and sends the ETH to `recipient`. */
export function unwrapWethCall(adapter: Address, args: { amount: bigint; recipient: Address }): MultiStepCall {
  return {
    target: adapter,
    data: encodeFunctionData({ abi: WethAdapterAbi, functionName: 'unwrapWeth', args: [args.amount, args.recipient] }),
  };
}
