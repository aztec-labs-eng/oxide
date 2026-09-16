import { EthAddress } from '@aztec/aztec.js/addresses';

import { parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { type PlainRefundDispatch, buildPlainRefundDispatch } from '@oxide/oxide-lib/plain_withdrawal.js';

/**
 * Refund dispatch through the canonical plain withdrawal executor, which pays `--relayer-tip` to
 * `--tip-recipient` and the remainder to `recipient`. `--executor` names the executor deployment.
 */
export function parseRefundDispatch(argv: readonly string[], recipient: EthAddress): PlainRefundDispatch {
  const executor = parseStringFlag(argv, 'executor');
  if (!executor) {
    throw new Error('--executor <plain-withdrawal-executor-address> is required.');
  }
  const tipRecipient = parseStringFlag(argv, 'tip-recipient');
  const relayerTip = parseStringFlag(argv, 'relayer-tip');
  return buildPlainRefundDispatch({
    executor: EthAddress.fromString(executor),
    recipient,
    relayerTip: relayerTip ? BigInt(relayerTip) : 0n,
    tipRecipient: tipRecipient ? EthAddress.fromString(tipRecipient) : undefined,
  });
}
