import { readFileSync } from 'node:fs';

import { withAnvilFork } from '../lib/anvil_fork.js';
import { address, bytes32, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';

export async function simulatePortal(
  inputs: Record<string, unknown>,
  token: string,
  forkUrl: string,
  prepare?: (rpc: string) => Promise<void>,
  forkBlockNumber?: number,
): Promise<{ portal: string; codeHash: string; runtime: string }> {
  stringField(token, 'Locked L2 token', bytes32);
  const portal = stringField(inputs.portal, 'Portal', address);
  const factory = stringField(inputs.portalFactory, 'PortalFactory', address);
  const owner = stringField(inputs.owner, 'Portal owner', address);
  const underlying = stringField(inputs.underlying, 'Underlying', address);
  const caps = ['txAmountCap', 'rate', 'globalLimit'].map(key => stringField(inputs[key], key, /^(0|[1-9][0-9]*)$/));
  return withAnvilFork(
    forkUrl,
    async rpc => {
      await prepare?.(rpc);
      const cast = (args: string[]) => run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
      if (cast(['code', portal]) === '0x') {
        cast(['rpc', 'anvil_impersonateAccount', owner]);
        cast(['rpc', 'anvil_setBalance', owner, '0x56bc75e2d63100000']);
        cast([
          'send',
          factory,
          'deployPortal(address,bytes32,(uint128,uint256,uint256))',
          underlying,
          token,
          `(${caps.join(',')})`,
          '--unlocked',
          '--from',
          owner,
        ]);
      }
      requireValue(
        cast(['call', portal, 'L2_TOKEN()(bytes32)']).toLowerCase() === token.toLowerCase(),
        'Simulated Portal binds another L2 token',
      );
      return {
        portal,
        codeHash: stringField(cast(['codehash', portal]), 'Portal runtime hash', bytes32),
        runtime: stringField(cast(['code', portal]), 'Portal runtime', /^0x([0-9a-fA-F]{2})+$/),
      };
    },
    forkBlockNumber,
  );
}

export async function computePortalPins(
  inputs: Record<string, unknown>,
  token: string,
  forkUrl: string,
  prepare?: (rpc: string) => Promise<void>,
  forkBlockNumber?: number,
): Promise<{ portal: string; codeHash: string }> {
  const { portal, codeHash } = await simulatePortal(inputs, token, forkUrl, prepare, forkBlockNumber);
  return { portal, codeHash };
}

export async function portalPins(args: string[]): Promise<void> {
  const [file, token, ...extra] = args;
  requireValue(file && token && extra.length === 0, 'usage: portal_pins BRIDGE_INPUTS_JSON LOCKED_L2_TOKEN');
  console.log(
    JSON.stringify(
      await computePortalPins(record(parseJson(readFileSync(file), 'Bridge inputs'), 'Bridge inputs'), token, l1Rpc()),
    ),
  );
}
