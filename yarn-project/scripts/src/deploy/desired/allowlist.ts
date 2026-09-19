import { addBeneficiary, readDomainOwner, readIsBeneficiary, readRegistrationController } from '@oxide/l1-contracts';

import type { Address } from 'viem';

import { addBeneficiaryCall, readFunderAllowlist } from '../fpc_funder_allowlist.js';
import type { DesiredContext } from './context.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';

export async function addFunderBinding(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  funderId: string,
  environmentBindings: string[],
) {
  const authority = context.spec.registrationOwner;
  const signer = authority.kind === 'secret' ? await context.signer(authority.signer) : undefined;
  const address = (authority.kind === 'external' ? authority.address : authority.signer.address) as Address;
  const controller = context.contracts.registrationController.address as Address;
  const funder = label.predicted.addresses.fpcFunder;
  const transition =
    'mode' in context.spec.contracts ? context.spec.contracts.transitions?.registrationController : undefined;
  const read = async () => {
    if (!transition) {
      return readFunderAllowlist(context.client, label.inputs.nameRegistry, funder);
    }
    const pointer = (await readRegistrationController(context.client, label.inputs.nameRegistry)).toLowerCase();
    if (pointer !== transition.address && pointer !== controller) {
      throw new Error('The registration pointer changed outside the transition.');
    }
    return {
      controller,
      domainOwner: await readDomainOwner(context.client, label.inputs.nameRegistry),
      allowlisted: await readIsBeneficiary(context.client, controller, funder),
    };
  };
  return resources.add({
    declaration: {
      id: `labels/${label.version}/bindings/funder-beneficiary`,
      kind: 'l1-binding',
      operation: signer ? 'converge' : 'read',
      dependencies: [
        funderId,
        'environment/contracts/nameRegistry',
        'environment/contracts/registrationController',
        ...environmentBindings,
      ],
      inputs: { controller, funder, signer: signer?.identity ?? { ...authority } },
    },
    observe: async () => {
      const registryCode = await context.client.getCode({ address: label.inputs.nameRegistry });
      const controllerCode = await context.client.getCode({ address: controller });
      const ready = { controller, domainOwner: address, allowlisted: false };
      if (!registryCode || registryCode === '0x' || !controllerCode || controllerCode === '0x') {
        return {
          state: null,
          complete: false,
          recoveryAfter: ['environment/contracts/registrationController', ...environmentBindings],
          recoveryStates: [ready],
          delta: { allowlist: funder, controller },
        };
      }
      const pointer = await readRegistrationController(context.client, label.inputs.nameRegistry);
      if (environmentBindings.length && BigInt(pointer) === 0n) {
        return {
          state: null,
          complete: false,
          recoveryAfter: environmentBindings,
          recoveryStates: [ready],
          delta: { allowlist: funder, controller },
        };
      }
      const current = await read();
      const status = {
        ...current,
        controller: current.controller.toLowerCase(),
        domainOwner: current.domainOwner.toLowerCase(),
      };
      const matches = status.controller === controller.toLowerCase() && status.domainOwner === address.toLowerCase();
      const blocked = !matches
        ? 'The registration controller or domain owner differs from desired state.'
        : !status.allowlisted && !signer
          ? addBeneficiaryCall({ controller, fpcFunder: funder, domainOwner: address })
          : undefined;
      return {
        state: { ...status },
        complete: matches && status.allowlisted,
        ...(blocked ? { blocked } : {}),
        delta: { allowlist: funder, controller },
      };
    },
    ...(signer
      ? {
          apply: async () => {
            await addBeneficiary(signer.wallet, context.client, controller, funder);
          },
        }
      : {}),
  });
}
