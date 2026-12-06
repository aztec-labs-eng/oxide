import { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import type { ExecutorCall } from '@oxide/l1-contracts';

/** Decode a `0x`-prefixed hex flag value to bytes. */
export function parseHexFlag(argv: readonly string[], name: string): Buffer | undefined {
  const value = parseStringFlag(argv, name);
  if (value === undefined) {
    return undefined;
  }
  if (!/^0x([0-9a-fA-F]{2})*$/.test(value)) {
    throw new Error(`--${name} must be a 0x-prefixed hex byte string, got "${value}".`);
  }
  return Buffer.from(value.slice(2), 'hex');
}

/**
 * The executor call that the Portal makes for a refund or a withdrawal. The executor is a contract that the Portal
 * pays and then calls, so its deployment decides the format of the payloads: `--executor <address>`,
 * `--user-payload <hex>` and `--relayer-payload <hex>`. The relayer payload is empty if omitted.
 */
export function parseExecutorCall(argv: readonly string[]): ExecutorCall {
  const executor = parseStringFlag(argv, 'executor');
  const userPayload = parseHexFlag(argv, 'user-payload');
  if (!executor || !userPayload) {
    throw new Error('--executor <address> and --user-payload <hex> are required.');
  }
  return {
    executor: EthAddress.fromString(executor),
    userPayload,
    relayerPayload: parseHexFlag(argv, 'relayer-payload') ?? Buffer.alloc(0),
  };
}
