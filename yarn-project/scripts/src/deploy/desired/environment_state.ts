import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { namehash } from 'viem/ens';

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
  return HANDLES.flatMap(([key, field]) => {
    const address = context.contracts[field]?.address;
    if (!address) {
      return [];
    }
    // Its own contract node as well as the shared dependencies: in an external-contracts spec the contract is a check
    // rather than a deploy, and a handle must not advertise an address whose check has not passed.
    return [
      addHandle(resources, context, key, address.toLowerCase(), [...dependencies, `environment/contracts/${field}`], {
        caseless: true,
      }),
    ];
  });
}

/**
 * Publishes the environment's ENS domain and its namehash to the shared SSM handles that readers outside this deploy
 * use. `manifest.ensDomain` is the only record of the domain, so the handles follow it rather than being seeded.
 *
 * They follow the ENS binding: a handle names a domain that clients can resolve, so it must not move before the record
 * on that domain names the module in service.
 */
export function addEnsStateHandles(
  resources: Resources,
  context: DesiredContext,
  ensBinding: string | undefined,
  dependencies: string[],
): string[] {
  const domain = context.spec.manifest.ensDomain;
  if (!domain || !ensBinding) {
    return [];
  }
  const after = [...dependencies, ensBinding];
  return [
    addHandle(resources, context, 'ens-domain', domain, after),
    addHandle(resources, context, 'ens-node', namehash(domain), after),
  ];
}

function addHandle(
  resources: Resources,
  context: DesiredContext,
  key: string,
  value: string,
  dependencies: string[],
  // An address reads the same in any case. Any other value is compared exactly: `namehash` does not fold case, so a
  // domain that differs only in case names another node.
  { caseless = false } = {},
): string {
  const name = `/oxide/${context.spec.environment}/shared/${key}`;

  const read = async (): Promise<string | undefined> => {
    try {
      const result = await context.aws.ssm.send(new GetParameterCommand({ Name: name }));
      const recorded = result.Parameter?.Value;
      return caseless ? recorded?.toLowerCase() : recorded;
    } catch (error) {
      if (error instanceof Error && error.name === 'ParameterNotFound') {
        return undefined;
      }
      throw error;
    }
  };

  return resources.add({
    declaration: {
      id: `environment/state/handles/${key}`,
      kind: 'state-handle',
      operation: 'converge',
      phase: 'cutover',
      dependencies: [...new Set(dependencies)].sort(),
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
  });
}
