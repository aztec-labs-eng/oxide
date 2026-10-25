import { type Address, type PublicClient, encodeFunctionData, parseAbi } from 'viem';

import { requireValue, stringField } from '../lib/commands.js';
import { type Json, decimal, operatorAddress, operatorContext, report, sameAddress } from './common.js';

const portalAbi = parseAbi([
  'function REGISTRY() view returns (address)',
  'function ROLLUP() view returns (address)',
  'function ROLLUP_VERSION() view returns (uint256)',
  'function $frozen() view returns (bool)',
  'function freeze()',
]);
const registryAbi = parseAbi([
  'function getCanonicalRollup() view returns (address)',
  'function getRollup(uint256) view returns (address)',
]);

export async function freezePlan(input: Json, registry: Address, signer: Address, client: PublicClient) {
  const version = BigInt(stringField(input.rollupVersion, 'source rollup version', decimal));
  requireValue(Array.isArray(input.portals) && input.portals.length > 0, 'give at least one source Portal');
  const portals = input.portals.map(value => operatorAddress(value, 'source Portal'));
  requireValue(
    new Set(portals.map(value => value.toLowerCase())).size === portals.length,
    'source Portals must be unique',
  );
  const source = await client.readContract({
    address: registry,
    abi: registryAbi,
    functionName: 'getRollup',
    args: [version],
  });
  const canonical = await client.readContract({
    address: registry,
    abi: registryAbi,
    functionName: 'getCanonicalRollup',
  });
  const plan = [];
  for (const portal of portals) {
    const read = <T extends 'REGISTRY' | 'ROLLUP' | 'ROLLUP_VERSION' | '$frozen'>(functionName: T) =>
      client.readContract({ address: portal, abi: portalAbi, functionName });
    requireValue(sameAddress(await read('REGISTRY'), registry), `${portal} uses another Registry`);
    requireValue(
      (await read('ROLLUP_VERSION')) === version && sameAddress(await read('ROLLUP'), source),
      `${portal} is not on the configured source rollup`,
    );
    const frozen = await read('$frozen');
    if (!frozen) {
      requireValue(!sameAddress(source, canonical), 'source rollup is still canonical; no Portal was frozen');
      await client.simulateContract({ account: signer, address: portal, abi: portalAbi, functionName: 'freeze' });
    }
    plan.push({ portal, frozen, action: frozen ? 'unchanged' : 'freeze' });
  }
  return plan;
}

export async function freezePortals(args: string[]): Promise<void> {
  const context = await operatorContext(args, 'freeze_portals');
  try {
    const { input, environment, signer, client, journal } = context;
    const plan = await freezePlan(input, environment.chain.registryAddress as Address, signer, client);
    for (const [index, item] of plan.entries()) {
      if (!context.write || item.frozen) {
        continue;
      }
      await context.send(
        `freeze-${index}`,
        item.portal,
        encodeFunctionData({ abi: portalAbi, functionName: 'freeze' }),
      );
      requireValue(
        await client.readContract({ address: item.portal, abi: portalAbi, functionName: '$frozen' }),
        `${item.portal} did not freeze`,
      );
      item.frozen = true;
    }
    journal.bind(
      'sourcePortals',
      plan.map(item => item.portal.toLowerCase()),
      context.write,
    );
    report(context.directory, {
      environment: environment.name,
      write: context.write,
      rollupVersion: input.rollupVersion,
      portals: plan,
    });
  } finally {
    context.close();
  }
}
