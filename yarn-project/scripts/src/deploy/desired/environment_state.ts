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
 * The handles are the only record of the environment a step-based command can see, and this deploy is what moves the
 * contracts, so without this they keep naming whichever generation last ran through the step path. A reader that acts
 * on a stale handle points production at a superseded contract, and the value it read looks valid.
 *
 * One resource per handle, published at cutover. A handle names the contract that is in service, so it must not move
 * before the contract it names is serving; and a single resource writing every handle could not resume, because a run
 * that failed between two writes would observe state its own saved plan no longer matches.
 */
export function addEnvironmentStateHandles(
  resources: Resources,
  context: DesiredContext,
  dependencies: string[],
): string[] {
  const prefix = `/oxide/${context.spec.environment}/shared`;

  return HANDLES.flatMap(([key, field]) => {
    const address = context.contracts[field]?.address;
    if (!address) {
      return [];
    }
    const name = `${prefix}/${key}`;
    const value = address.toLowerCase();

    const read = async (): Promise<string | undefined> => {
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

    return [
      resources.add({
        declaration: {
          id: `environment/state/handles/${key}`,
          kind: 'state-handle',
          operation: 'converge',
          phase: 'cutover',
          // Its own contract node as well as the shared dependencies: in an external-contracts spec the contract is
          // a check rather than a deploy, and a handle must not advertise an address whose check has not passed.
          dependencies: [...new Set([...dependencies, `environment/contracts/${field}`])].sort(),
          inputs: { handle: name, value },
        },
        observe: async (): Promise<Observation> => {
          const recorded = await read();
          return {
            state: { recorded: recorded ?? null },
            complete: recorded === value,
            delta: { handle: name, to: value },
          };
        },
        apply: async () => {
          await context.aws.ssm.send(
            new PutParameterCommand({ Name: name, Value: value, Type: 'String', Overwrite: true }),
          );
        },
      }),
    ];
  });
}
