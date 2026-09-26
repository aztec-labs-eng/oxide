import { FunctionSelector, loadContractArtifact } from '@aztec/stdlib/abi';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';

import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

import type { E2ECoverageConfig } from '../config.js';
import type { L2Contract, L2Index, L2Unit } from './l2_format.js';

/** aztec-nr generates these functions in every contract, so they are not entrypoints of the contract's own code. */
export const MACRO_FUNCTIONS = new Set(['public_dispatch', 'sync_state', 'offchain_receive']);

/**
 * Builds the Noir part of the index from the compiled contract artifacts: every private, utility and public function
 * except the aztec-nr macro functions. Public view functions are listed but not gated. The class id and the public
 * selectors let the collector name the function of each enqueued public call.
 */
export async function buildL2Index(config: E2ECoverageConfig): Promise<L2Index | undefined> {
  if (!config.l2) {
    return undefined;
  }
  const contracts: L2Contract[] = [];
  const units: L2Unit[] = [];
  for (const path of config.l2.artifacts) {
    const compiled = JSON.parse(readFileSync(path, 'utf8')) as Parameters<typeof loadContractArtifact>[0];
    const artifact = loadContractArtifact(compiled);
    const { id } = await getContractClassFromArtifact(artifact);
    const publicSelectors: Record<string, string> = {};
    for (const fn of artifact.nonDispatchPublicFunctions) {
      publicSelectors[(await FunctionSelector.fromNameAndParameters(fn.name, fn.parameters)).toString()] = fn.name;
    }
    contracts.push({
      name: artifact.name,
      artifact: relative(config.root, path),
      classId: id.toString(),
      publicSelectors,
    });
    for (const fn of [...artifact.functions, ...artifact.nonDispatchPublicFunctions]) {
      if (MACRO_FUNCTIONS.has(fn.name)) {
        continue;
      }
      const kind = fn.functionType as L2Unit['kind'];
      units.push({
        id: `noir:${artifact.name}.${fn.name}`,
        contract: artifact.name,
        name: fn.name,
        kind,
        gated: !(kind === 'public' && fn.isStatic),
      });
    }
  }
  units.sort((a, b) => a.id.localeCompare(b.id));
  return { contracts, units, notApplicable: config.l2.notApplicable };
}
