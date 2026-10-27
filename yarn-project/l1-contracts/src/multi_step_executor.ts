import {
  type Abi,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type EncodeFunctionDataParameters,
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

import { MultiStepExecutorAbi } from './artifacts.js';
import type { PortalWithdrawArgs } from './oxide_portal.js';
import { assertRecoveryCommitment } from './recovery_commitment.js';

export { MultiStepExecutorAbi, MultiStepExecutorBytecode } from './artifacts.js';
export { CurveAdapterAbi, CurveAdapterBytecode, MakerPsmAdapterAbi, MakerPsmAdapterBytecode } from './artifacts.js';
export { UniswapV3AdapterAbi, UniswapV3AdapterBytecode, WethAdapterAbi, WethAdapterBytecode } from './artifacts.js';
export { PortalDepositAdapterAbi, PortalDepositAdapterBytecode } from './artifacts.js';

/** The amount of an adapter call that means all the balance: `type(uint256).max`. */
export const ALL_BALANCE = maxUint256;

/** Mirror of `MultiStepExecutor.Transfer`. */
export interface MultiStepTransfer {
  /** A fixed amount. {@link MultiStepPayload.remainderRecipient} gets what the transfers do not send. */
  amount: bigint;
  recipient: Address;
}

/** Mirror of `MultiStepExecutor.Step`: a call that the executor makes after the transfers. */
export interface MultiStepStep {
  target: Address;
  data: Hex;
}

/** Mirror of `MultiStepExecutor.UserPayload`. */
export interface MultiStepPayload {
  /** The amount of the asset that the executor pays to the tip recipient of the relayer payload. */
  relayerTip: bigint;
  /** `deriveRecoveryCommitment(recoverySalt, account)`. The account signs `recover` if the calls cannot run. */
  recoveryCommitment: Hex;
  /** Gets the asset that is left after the relayer tip and the transfers. */
  remainderRecipient: Address;
  transfers: MultiStepTransfer[];
  steps: MultiStepStep[];
}

const MULTI_STEP_PAYLOAD_PARAMETERS = parseAbiParameters(
  '(uint256 relayerTip, bytes32 recoveryCommitment, address remainderRecipient, (uint256 amount, address recipient)[] transfers, (address target, bytes data)[] steps)',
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
    remainderRecipient: decoded.remainderRecipient,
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
  if (payload.remainderRecipient.toLowerCase() === zeroAddress) {
    throw new Error('Multi-step remainder recipient must not be zero.');
  }
  payload.transfers.forEach((transfer, i) => {
    if (transfer.recipient.toLowerCase() === zeroAddress) {
      throw new Error(`Multi-step transfer ${i} recipient must not be zero.`);
    }
    if (transfer.amount === ALL_BALANCE) {
      throw new Error(`Multi-step transfer ${i} must send a fixed amount, not ALL_BALANCE.`);
    }
  });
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

/** A step that calls `functionName` of `abi` on the adapter at `adapter`. */
export function adapterStep<const abi extends Abi, functionName extends ContractFunctionName<abi, 'nonpayable'>>(
  adapter: Address,
  abi: abi,
  functionName: functionName,
  args: ContractFunctionArgs<abi, 'nonpayable', functionName>,
): MultiStepStep {
  // viem cannot infer the encode parameters of a generic function name.
  return { target: adapter, data: encodeFunctionData({ abi, functionName, args } as EncodeFunctionDataParameters) };
}
