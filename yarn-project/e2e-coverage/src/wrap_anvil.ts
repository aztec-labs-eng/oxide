import { EthCheatCodes } from '@aztec/ethereum/test';

import { blockNumber } from './l1/rpc.js';
import { coverageSession } from './session.js';

const REORG_METHODS = ['reorg', 'reorgTo', 'reorgWithReplacement'] as const;
let tripwireInstalled = false;

/**
 * Makes the three `EthCheatCodes` reorg methods mark the collector of their endpoint as not valid. The collector
 * traces each block once at the end, so blocks that a reorg removes are never traced. The patch is on the prototype,
 * because the automine sequencer makes its own `EthCheatCodes` instance.
 */
function installReorgTripwire(): void {
  if (tripwireInstalled) {
    return;
  }
  tripwireInstalled = true;
  const proto = EthCheatCodes.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of REORG_METHODS) {
    const original = proto[method];
    proto[method] = function (this: EthCheatCodes, ...args: unknown[]) {
      for (const collector of coverageSession()?.collectorsFor(this.rpcUrls) ?? []) {
        collector.fail(`L1 reorg (EthCheatCodes.${method}) is not supported`);
      }
      return original.apply(this, args);
    };
  }
}

/**
 * Records the L1 code that runs on this anvil, when coverage is on. Call it right after the anvil starts, or right
 * after the setup whose L1 transactions and contracts are not measured: code that exists at this point is never
 * measured. `anvil.stop` is replaced: the real stop waits until the test environment traces the blocks after the last
 * hook.
 */
export async function wrapAnvil(anvil: { stop(): Promise<void> }, rpcUrl: string): Promise<void> {
  const session = coverageSession();
  if (!session) {
    return;
  }
  installReorgTripwire();
  const head = await blockNumber(rpcUrl);
  const collector = session.addCollector(rpcUrl, head + 1, head);
  collector.deferStop(anvil.stop.bind(anvil));
  anvil.stop = () => Promise.resolve();
}
