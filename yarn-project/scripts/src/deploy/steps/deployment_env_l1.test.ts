import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';

import { describe, expect, it } from '@jest/globals';
import type { PublicClient } from 'viem';

import { ZERO_ADDRESS } from '../../lib/deployment_env_manifest.js';
import {
  type NameRegistryPointers,
  PRESERVE_FLAG,
  ROLL_ACCOUNT_FACTORY_FLAG,
  planActivation,
  planPointerUpdates,
  requirePointersUnmoved,
  resolveRegistrationSchedule,
  selectPreserved,
} from './deployment_env_l1.js';

const ARGV0 = ['node', 'deployment_env_l1.js'];

describe('resolveRegistrationSchedule', () => {
  it('takes the schedule from the profile on a deployment env that does not require it restated', () => {
    expect(resolveRegistrationSchedule(profileFor('dev'), ARGV0)).toEqual({
      registrationMin: 9_500_000_000_000_000_000n,
      registrationFee: 5_000_000_000_000_000_000n,
    });
  });

  // Real money, so the operator types the numbers and the profile checks the typing.
  it('refuses a prod deploy that does not restate the schedule', () => {
    expect(() => resolveRegistrationSchedule(profileFor('prod'), ARGV0)).toThrow(/requires --registration-min/);
    expect(() =>
      resolveRegistrationSchedule(profileFor('prod'), [...ARGV0, '--registration-min', '9500000000000000000']),
    ).toThrow(/requires --registration-fee/);
  });

  it('accepts a prod deploy that restates the schedule the profile carries', () => {
    expect(
      resolveRegistrationSchedule(profileFor('prod'), [
        ...ARGV0,
        '--registration-min',
        '9500000000000000000',
        '--registration-fee',
        '5000000000000000000',
      ]),
    ).toEqual({ registrationMin: 9_500_000_000_000_000_000n, registrationFee: 5_000_000_000_000_000_000n });
  });

  // A flag is confirmation, never an override: repricing belongs in the profile, where it is reviewed.
  it('refuses a flag that disagrees with the profile, on any deployment env', () => {
    expect(() =>
      resolveRegistrationSchedule(profileFor('dev'), [...ARGV0, '--registration-fee', '4000000000000000000']),
    ).toThrow(/disagrees with the 'dev' profile's 5000000000000000000/);
    expect(() =>
      resolveRegistrationSchedule(profileFor('prod'), [
        ...ARGV0,
        '--registration-min',
        '9500000000000000000',
        '--registration-fee',
        '1',
      ]),
    ).toThrow(/disagrees with the 'prod' profile/);
  });
});

const RESOLVER = '0x1111111111111111111111111111111111111111' as const;
const METADATA = '0x2222222222222222222222222222222222222222' as const;
const CONTROLLER = '0x3333333333333333333333333333333333333333' as const;
const UNSET: NameRegistryPointers = {
  resolver: ZERO_ADDRESS,
  accountMetadataRegistry: ZERO_ADDRESS,
  registrationController: ZERO_ADDRESS,
};
const LIVE: NameRegistryPointers = {
  resolver: RESOLVER,
  accountMetadataRegistry: METADATA,
  registrationController: CONTROLLER,
};

describe('planPointerUpdates', () => {
  const FRESH = {};
  const RETIRED = { retireController: CONTROLLER };

  it('sets every pointer on a registry this run deploys', () => {
    expect(planPointerUpdates(false, UNSET, FRESH)).toEqual({
      updateResolver: true,
      updateAccountMetadataRegistry: true,
      updateRegistrationController: true,
      was: UNSET,
    });
  });

  // A registry this run deploys carries nothing, so the decision does not depend on what the operator states.
  it('sets every pointer on a registry this run deploys even where a previous generation exists', () => {
    expect(planPointerUpdates(false, LIVE, FRESH).updateResolver).toBe(true);
  });

  it('sets every pointer on a preserved registry that carries none, which is a fresh deployment env', () => {
    expect(planPointerUpdates(true, UNSET, FRESH)).toEqual({
      updateResolver: true,
      updateAccountMetadataRegistry: true,
      updateRegistrationController: true,
      was: UNSET,
    });
  });

  // The Pool deployed against a preserved registry reads this pointer on every sweep and this generation's module
  // does not answer that call, so a move strands every SIPA that holds funds. No decision unlocks it.
  it('never moves the resolver pointer of a preserved registry that already carries one', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA).updateResolver).toBe(false);
  });

  // The preserved set keeps the registry the pointer already names, so there is nothing to re-point.
  it('leaves the metadata pointer of a preserved registry alone', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA).updateAccountMetadataRegistry).toBe(false);
  });

  // The preserved address comes from recorded state and the pointer comes from the chain, so they can disagree.
  it('refuses a preserved metadata registry the NameRegistry does not name', () => {
    expect(() => planPointerUpdates(true, LIVE, RETIRED, RESOLVER)).toThrow(/recorded state and the chain disagree/);
  });

  it('refuses to move the registration controller of a preserved registry without the retirement decision', () => {
    expect(() => planPointerUpdates(true, { ...UNSET, registrationController: CONTROLLER }, FRESH)).toThrow(
      /--retire-legacy-registrations/,
    );
  });

  // The setter cannot compare and set, so naming the controller is what makes a retry against a moved pointer
  // refuse rather than retire a generation the operator never saw.
  it('refuses a retirement decision that names a different controller', () => {
    expect(() => planPointerUpdates(true, LIVE, { retireController: RESOLVER }, METADATA)).toThrow(
      /--retire-legacy-registrations/,
    );
  });

  it('moves the registration controller once the operator decides to retire the previous generation', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA)).toEqual({
      updateResolver: false,
      updateAccountMetadataRegistry: false,
      updateRegistrationController: true,
      was: LIVE,
    });
  });

  // The controller value the decision read is carried out, so the write can refuse state that moved under it.
  it('reports the snapshot the decision was made against', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA).was).toEqual(LIVE);
  });
});

describe('planActivation', () => {
  const PRESERVED = {
    nameRegistry: '0x4444444444444444444444444444444444444444' as const,
    namePortal: '0x5555555555555555555555555555555555555555' as const,
    accountMetadataRegistry: METADATA,
  };

  /** A read-only client that answers the three NameRegistry pointers and counts every call. */
  function readerOf(pointers: NameRegistryPointers) {
    const calls: string[] = [];
    const client = {
      readContract: ({ functionName }: { functionName: keyof NameRegistryPointers }) => {
        calls.push(functionName);
        return Promise.resolve(pointers[functionName]);
      },
    };
    return { calls, client: client as unknown as PublicClient };
  }

  // The refusal costs nothing here. The same refusal after the deployments leaves the verifier, the transcript
  // library, the SIPA factory, the resolver, the controller, the account factory and its account implementation on
  // chain with nothing recording them, so the next run deploys them again.
  it('refuses a preserved registry without the retirement decision, and reads only', async () => {
    const { calls, client } = readerOf(LIVE);
    await expect(planActivation(client, { survivors: PRESERVED, decided: {} })).rejects.toThrow(
      /--retire-legacy-registrations/,
    );
    expect(calls).toEqual(['resolver', 'accountMetadataRegistry', 'registrationController']);
  });

  it('refuses a preserved metadata registry the NameRegistry does not name', async () => {
    const { client } = readerOf({ ...LIVE, accountMetadataRegistry: RESOLVER });
    await expect(
      planActivation(client, { survivors: PRESERVED, decided: { retireController: CONTROLLER } }),
    ).rejects.toThrow(/recorded state and the chain disagree/);
  });

  // A registry this run deploys holds three zero pointers, so there is nothing to read and every pointer moves.
  it('reads no pointer for a registry this run deploys', async () => {
    const { calls, client } = readerOf(LIVE);
    expect(await planActivation(client, { survivors: undefined, decided: {} })).toEqual({
      updateResolver: true,
      updateAccountMetadataRegistry: true,
      updateRegistrationController: true,
      was: UNSET,
    });
    expect(calls).toEqual([]);
  });

  it('carries the live controller the decision was made against', async () => {
    const { client } = readerOf(LIVE);
    expect(await planActivation(client, { survivors: PRESERVED, decided: { retireController: CONTROLLER } })).toEqual({
      updateResolver: false,
      updateAccountMetadataRegistry: false,
      updateRegistrationController: true,
      was: LIVE,
    });
  });
});

describe('requirePointersUnmoved', () => {
  const REGISTRY = '0x4444444444444444444444444444444444444444' as const;
  const reader = (pointers: NameRegistryPointers) =>
    ({
      readContract: ({ functionName }: { functionName: keyof NameRegistryPointers }) =>
        Promise.resolve(pointers[functionName]),
    }) as unknown as PublicClient;

  it('passes state that did not move, whatever the case of the recorded value', async () => {
    await expect(
      requirePointersUnmoved(reader(LIVE), REGISTRY, { ...LIVE, resolver: RESOLVER.toUpperCase() }),
    ).resolves.toBeUndefined();
  });

  // The deployments sit between the plan and the write, so the run refuses rather than overwrite a pointer that
  // another operator moved in that window.
  it('refuses when any pointer moved after the plan read it', async () => {
    await expect(
      requirePointersUnmoved(reader({ ...LIVE, registrationController: RESOLVER }), REGISTRY, LIVE),
    ).rejects.toThrow(/registrationController 0x3333333333333333333333333333333333333333 -> 0x1111/);
    await expect(
      requirePointersUnmoved(reader({ ...LIVE, accountMetadataRegistry: RESOLVER }), REGISTRY, LIVE),
    ).rejects.toThrow(/accountMetadataRegistry/);
    await expect(requirePointersUnmoved(reader({ ...LIVE, resolver: METADATA }), REGISTRY, LIVE)).rejects.toThrow(
      /resolver/,
    );
  });
});

const RECORDED = {
  nameRegistry: '0x4444444444444444444444444444444444444444',
  namePortal: '0x5555555555555555555555555555555555555555',
  accountFactory: '0x6666666666666666666666666666666666666666',
  accountMetadataRegistry: METADATA,
  paymaster: ZERO_ADDRESS,
  resolverProofVerifier: ZERO_ADDRESS,
  entryPoint: ZERO_ADDRESS,
  sipaFactory: ZERO_ADDRESS,
  sipaResolver: ZERO_ADDRESS,
  registrationController: CONTROLLER,
};

describe('selectPreserved', () => {
  it('keeps nothing without the preserve flag', () => {
    expect(selectPreserved(ARGV0, RECORDED)).toBeUndefined();
  });

  it('keeps the registry, the portal, the metadata registry and the factory under the preserve flag', () => {
    expect(selectPreserved([...ARGV0, PRESERVE_FLAG], RECORDED)).toEqual({
      nameRegistry: RECORDED.nameRegistry,
      namePortal: RECORDED.namePortal,
      accountMetadataRegistry: METADATA,
      accountFactory: RECORDED.accountFactory,
    });
  });

  it('keeps the registry, the portal and the metadata registry but not the factory under the roll flag', () => {
    expect(selectPreserved([...ARGV0, PRESERVE_FLAG, ROLL_ACCOUNT_FACTORY_FLAG], RECORDED)).toEqual({
      nameRegistry: RECORDED.nameRegistry,
      namePortal: RECORDED.namePortal,
      accountMetadataRegistry: METADATA,
    });
  });

  it('refuses the roll flag without the preserve flag', () => {
    expect(() => selectPreserved([...ARGV0, ROLL_ACCOUNT_FACTORY_FLAG], RECORDED)).toThrow(
      new RegExp(`${ROLL_ACCOUNT_FACTORY_FLAG} .*${PRESERVE_FLAG}`),
    );
  });

  it('refuses to preserve a deployment env that recorded no contracts', () => {
    expect(() => selectPreserved([...ARGV0, PRESERVE_FLAG], undefined)).toThrow(/has not recorded/);
  });

  it('refuses to preserve a deployment env whose recorded set has a gap', () => {
    expect(() => selectPreserved([...ARGV0, PRESERVE_FLAG], { ...RECORDED, namePortal: undefined })).toThrow(
      /has not recorded: namePortal/,
    );
  });

  it('does not require a recorded factory when the factory rolls', () => {
    expect(
      selectPreserved([...ARGV0, PRESERVE_FLAG, ROLL_ACCOUNT_FACTORY_FLAG], {
        ...RECORDED,
        accountFactory: ZERO_ADDRESS,
      })?.accountFactory,
    ).toBeUndefined();
  });
});
