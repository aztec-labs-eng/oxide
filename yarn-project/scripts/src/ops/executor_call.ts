import { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import type { ExecutorCall } from '@oxide/oxide-lib/executor.js';
import { buildPlainExecutorCall } from '@oxide/oxide-lib/plain_withdrawal_executor.js';

/**
 * Executor call for a refund through the canonical plain withdrawal executor, which pays `--relayer-tip` to
 * `--tip-recipient` and the remainder to `recipient`. `--executor` names the executor deployment.
 */
export function parseExecutorCall(argv: readonly string[], recipient: EthAddress): ExecutorCall {
  const executor = parseStringFlag(argv, 'executor');
  if (!executor) {
    throw new Error('--executor <plain-withdrawal-executor-address> is required.');
  }
  const tipRecipient = parseStringFlag(argv, 'tip-recipient');
  const relayerTip = parseStringFlag(argv, 'relayer-tip');
  return buildPlainExecutorCall({
    executor: EthAddress.fromString(executor),
    recipient,
    relayerTip: relayerTip ? BigInt(relayerTip) : 0n,
    tipRecipient: tipRecipient ? EthAddress.fromString(tipRecipient) : undefined,
  });
}
