// The bridge suites use no executor contract: the L1 recipient of a withdrawal or a refund is its own executor. The
// Portal requires code at the executor, pays the executor, and then calls `execute` on it. A STOP as the recipient's
// code accepts that call, so the Portal pays the recipient and the withdrawal or the refund succeeds. A test that
// checks what the Portal passes to the executor installs the logging variant: it logs its calldata and then stops.
import type { EthCheatCodes } from '@aztec-labs/ethereum/test';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { ExecutorCall } from '@oxide/l1-contracts';

import { type Hex, type TransactionReceipt, encodeFunctionData, parseAbi, toHex } from 'viem';

const STOP = '0x00';
// CALLDATASIZE PUSH0 PUSH0 CALLDATACOPY CALLDATASIZE PUSH0 LOG0 STOP: copies the calldata to memory, logs it with no
// topic, and stops.
const LOG_CALLDATA = '0x365f5f37365fa000';

/** `IExecutor.execute` (l1-contracts/src/core/interfaces/IExecutor.sol), which the Portal calls on the executor. */
const EXECUTE_ABI = parseAbi(['function execute(uint8 flow, uint256 amount, bytes userPayload, bytes relayerPayload)']);

/** The values of `IExecutor.Flow`, in the order of the Solidity enum. */
export enum ExecutorFlow {
  Withdrawal,
  FrozenNotesRefund,
  FrozenDepositsRefund,
  UnprocessedDepositRefund,
}

/** The executor call that pays `recipient`. The user payload is the recipient's address, and nothing decodes it. */
export function selfExecutorCall(recipient: EthAddress): ExecutorCall {
  return { executor: recipient, userPayload: recipient.toBuffer(), relayerPayload: Buffer.alloc(0) };
}

/**
 * Put a STOP at `recipient`, so that the Portal can pay it and call it as the executor. With `logCalldata`, the code
 * also logs the calldata of each call (see {@link loggedCalldata}). Refuses a `recipient` that holds other code, such
 * as a real executor, which the self executor would replace.
 */
export async function installSelfExecutor(
  cheatCodes: EthCheatCodes,
  recipient: EthAddress,
  { logCalldata = false }: { logCalldata?: boolean } = {},
): Promise<void> {
  const code = await cheatCodes.publicClient.getCode({ address: recipient.toString() });
  if (code !== undefined && code !== '0x' && code !== STOP && code !== LOG_CALLDATA) {
    throw new Error(`${recipient} holds code, so it cannot be its own executor. Pass the executor call instead.`);
  }
  await cheatCodes.etch(recipient, logCalldata ? LOG_CALLDATA : STOP);
}

/** The calldata of the `execute` call with which the Portal pays `amount` to the executor of `executorCall`. */
export function executeCalldata(flow: ExecutorFlow, amount: bigint, executorCall: ExecutorCall): Hex {
  return encodeFunctionData({
    abi: EXECUTE_ABI,
    functionName: 'execute',
    args: [flow, amount, toHex(executorCall.userPayload), toHex(executorCall.relayerPayload)],
  });
}

/** The calldata that a self executor installed with `logCalldata` at `executor` logged in `receipt`, in log order. */
export function loggedCalldata(receipt: TransactionReceipt, executor: EthAddress): Hex[] {
  return receipt.logs
    .filter(log => log.address.toLowerCase() === executor.toString().toLowerCase() && log.topics.length === 0)
    .map(log => log.data);
}
