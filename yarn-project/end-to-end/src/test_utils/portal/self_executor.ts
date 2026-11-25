// The bridge suites use no executor contract: the L1 recipient of a withdrawal or a refund is its own executor. The
// Portal requires code at the executor, pays the executor, and then calls `execute` on it. A STOP as the recipient's
// code accepts that call, so the Portal pays the recipient and the withdrawal or the refund succeeds.
import type { EthCheatCodes } from '@aztec-labs/ethereum/test';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { ExecutorCall } from '@oxide/l1-contracts';

const STOP = '0x00';

/** The executor call that pays `recipient`. The user payload is the recipient's address, and nothing decodes it. */
export function selfExecutorCall(recipient: EthAddress): ExecutorCall {
  return { executor: recipient, userPayload: recipient.toBuffer(), relayerPayload: Buffer.alloc(0) };
}

/**
 * Put a STOP at `recipient`, so that the Portal can pay it and call it as the executor. Refuses a `recipient` that holds
 * other code, such as a real executor, which a STOP would replace.
 */
export async function installSelfExecutor(cheatCodes: EthCheatCodes, recipient: EthAddress): Promise<void> {
  const code = await cheatCodes.publicClient.getCode({ address: recipient.toString() });
  if (code !== undefined && code !== '0x' && code !== STOP) {
    throw new Error(`${recipient} holds code, so it cannot be its own executor. Pass the executor call instead.`);
  }
  await cheatCodes.etch(recipient, STOP);
}
