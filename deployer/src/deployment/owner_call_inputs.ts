import type { ParsedSpec, Plan, PreparedResource } from 'etherplan';
import type { PublicClient } from 'viem';

import { record, requireValue, stringField } from '../lib/commands.js';

type Json = Record<string, unknown>;
const jsonValue = (value: unknown): unknown =>
  typeof value === 'bigint' ? value.toString() : Array.isArray(value) ? value.map(jsonValue) : value;

// Keep the before values of interrupted calls; later reads can already see their successful writes.
export async function prepareOwnerCallInputs(
  variables: Json,
  spec: ParsedSpec,
  resources: PreparedResource[],
  client: PublicClient,
  unfinished: Plan | null,
): Promise<void> {
  const owner = stringField(variables.portalOwner, 'Portal owner').toLowerCase();
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  for (const instance of spec.modules?.instances ?? []) {
    const [module, index, ...nested] = instance.path;
    if (nested.length || typeof index !== 'object' || !['bridge', 'migration'].includes(String(module))) continue;
    const values = record(
      record(variables[module === 'bridge' ? 'bridges' : 'migrationFeatures'], 'owner modules')[index.key],
      'owner module',
    );
    for (const [name, id] of Object.entries(instance.resources.call ?? {})) {
      const flow = /^setFlowPricing([0-3])$/.exec(name);
      let target: Json;
      let field: string;
      if (module === 'bridge' && flow) {
        target = record(record(values.flowPricing, 'flow pricing')[`flow${flow[1]}`], 'flow');
        field = 'previous';
      } else if (module === 'bridge' && name === 'setStablecoinPricing') {
        target = values;
        field = 'previousStablecoinPricing';
      } else if (module === 'migration' && name === 'setConfig') {
        target = values;
        field = 'previousConfig';
      } else continue;
      const call = resources.find(resource => resource.id === id);
      requireValue(call?.kind === 'call', `missing owner call ${id}`);
      const code = await client.getCode({ address: call.address, blockNumber });
      if (!code || code === '0x') continue;
      const observedOwner = await client.readContract({
        address: call.address,
        abi: call.abi,
        functionName: 'owner',
        blockNumber,
      });
      requireValue(String(observedOwner).toLowerCase() === owner, `${id} owner differs from the Portal owner`);
      const saved = unfinished?.resources.find(
        resource =>
          resource.id === id &&
          resource.kind === 'call' &&
          resource.address.toLowerCase() === call.address.toLowerCase() &&
          resource.method === call.method &&
          resource.check.functionName === call.check.functionName &&
          JSON.stringify(resource.check.args) === JSON.stringify(call.check.args),
      );
      target[field] =
        saved?.kind === 'call'
          ? saved.before.expected
          : jsonValue(
              await client.readContract({
                address: call.address,
                abi: call.abi,
                functionName: call.check.functionName,
                args: call.check.args,
                blockNumber,
              }),
            );
    }
  }
}
