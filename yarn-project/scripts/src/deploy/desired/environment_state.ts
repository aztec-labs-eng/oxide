import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';

import type { DesiredContext } from './context.js';
import type { Observation } from './plan.js';
import type { Resources } from './resources.js';
import type { EnvironmentContracts } from './spec.js';

/** The shared SSM handle each environment contract is published under. */
const HANDLES = [
  ['name-registry', 'nameRegistry'],
  ['account-metadata-registry', 'accountMetadataRegistry'],
  ['account-factory', 'accountFactory'],
  ['resolver-proof-verifier', 'resolverProofVerifier'],
  ['entry-point', 'entryPoint'],
  ['sipa-factory', 'sipaFactory'],
  ['sipa-resolver', 'sipaResolver'],
  ['registration-terms', 'registrationController'],
  ['name-portal', 'namePortal'],
  ['paymaster', 'paymaster'],
  ['zk-transcript-lib', 'zkTranscriptLib'],
] as const satisfies readonly (readonly [string, keyof EnvironmentContracts])[];

/**
 * Publishes the environment's contract addresses to the shared SSM handles that readers outside this deploy use.
 *
 * The handles are the only record of the environment a step-based command can see, and this deploy is what moves
 * the contracts, so without this they keep naming whichever generation last ran through the step path. A reader
 * that acts on a stale handle points production at a superseded contract, and the value it read looks valid.
 */
export function addEnvironmentStateHandles(
  resources: Resources,
  context: DesiredContext,
  dependencies: string[],
): string {
  const prefix = `/oxide/${context.spec.environment}/shared`;
  const expected = HANDLES.flatMap(([key, field]) => {
    const address = context.contracts[field]?.address;
    return address ? [{ name: `${prefix}/${key}`, value: address.toLowerCase() }] : [];
  });

  const read = async (name: string): Promise<string | undefined> => {
    try {
      const result = await context.aws.ssm.send(new GetParameterCommand({ Name: name }));
      return result.Parameter?.Value?.toLowerCase();
    } catch (error) {
      if (error instanceof Error && error.name === 'ParameterNotFound') {
        return undefined;
      }
      throw error;
    }
  };

  const stale = async (): Promise<{ name: string; value: string; found: string | undefined }[]> => {
    const found = await Promise.all(expected.map(handle => read(handle.name)));
    return expected.map((handle, i) => ({ ...handle, found: found[i] })).filter(h => h.found !== h.value);
  };

  return resources.add({
    declaration: {
      id: 'environment/state/handles',
      kind: 'state-handle',
      operation: 'converge',
      dependencies: [...dependencies].sort(),
      inputs: { handles: expected },
    },
    observe: async (): Promise<Observation> => {
      const drifted = await stale();
      return {
        state: { drifted: drifted.map(h => ({ handle: h.name, recorded: h.found ?? null })) },
        complete: drifted.length === 0,
        delta: { handles: drifted.map(h => ({ handle: h.name, to: h.value })) },
      };
    },
    apply: async () => {
      for (const handle of await stale()) {
        await context.aws.ssm.send(
          new PutParameterCommand({ Name: handle.name, Value: handle.value, Type: 'String', Overwrite: true }),
        );
      }
    },
  });
}
