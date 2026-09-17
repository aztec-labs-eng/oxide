import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { addBeneficiary, readDomainOwner, readIsBeneficiary, readRegistrationController } from '@oxide/l1-contracts';

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Address } from 'viem';

import { readFunderAllowlist } from '../fpc_funder_allowlist.js';
import type { DesiredContext } from './context.js';
import { assertFrontendCheckout } from './frontend.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';

export async function addFunderBinding(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  funderId: string,
  environmentBindings: string[],
  frontend?: { checkout?: string; profile?: string },
) {
  const authority = context.spec.registrationOwner;
  const signer = authority.kind === 'secret' ? await context.signer(authority.signer) : undefined;
  const address = authority.kind === 'kms' ? authority.address : authority.signer.address;
  const controller = context.contracts.registrationController.address as Address;
  const transition =
    'mode' in context.spec.contracts ? context.spec.contracts.transitions?.registrationController : undefined;
  const read = async () => {
    if (!transition) {
      return readFunderAllowlist(context.client, label.inputs.nameRegistry, label.predicted.addresses.fpcFunder);
    }
    const pointer = (await readRegistrationController(context.client, label.inputs.nameRegistry)).toLowerCase();
    if (pointer !== transition.address && pointer !== controller) {
      throw new Error('The registration pointer changed outside the transition.');
    }
    return {
      controller,
      domainOwner: await readDomainOwner(context.client, label.inputs.nameRegistry),
      allowlisted: await readIsBeneficiary(context.client, controller, label.predicted.addresses.fpcFunder),
    };
  };
  const runKms = async (operation: 'inspect' | 'apply') => {
    if (authority.kind !== 'kms' || !frontend?.checkout) {
      throw new Error('A KMS registration owner requires the pinned frontend checkout.');
    }
    await assertFrontendCheckout(context, frontend.checkout);
    const directory = mkdtempSync(path.join(tmpdir(), 'oxide-allowlist-'));
    try {
      const file = path.join(directory, 'call.json');
      writeFileSync(
        file,
        JSON.stringify({
          ...authority,
          operation,
          chainId: context.spec.l1.chainId,
          registry: label.inputs.nameRegistry,
          controller,
          ...(transition ? { previousController: transition } : {}),
          funder: label.predicted.addresses.fpcFunder,
        }),
        { mode: 0o600 },
      );
      const credentials = await cliCredentialProvider(frontend.profile)();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DESIRED_L1_RPC_URL: context.rpc.value(),
        AWS_ACCESS_KEY_ID: credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        AWS_SESSION_TOKEN: credentials.sessionToken ?? '',
      };
      delete env.AWS_PROFILE;
      delete env.AWS_SECURITY_TOKEN;
      await promisify(execFile)(
        'pnpm',
        ['--filter', '@obsidion/backend', 'exec', 'tsx', 'scripts/desired-allowlist.ts', file],
        { cwd: frontend.checkout, env, maxBuffer: 1024 * 1024 },
      );
    } catch {
      throw new Error(
        operation === 'inspect'
          ? 'KMS signer inspection failed before any allowlist transaction.'
          : 'KMS allowlisting failed. Check the beneficiary on chain before retrying.',
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  if (authority.kind === 'kms') {
    await runKms('inspect');
  }
  return resources.add({
    declaration: {
      id: `labels/${label.version}/bindings/funder-beneficiary`,
      kind: 'l1-binding',
      operation: 'converge',
      dependencies: [
        funderId,
        'environment/contracts/nameRegistry',
        'environment/contracts/registrationController',
        ...environmentBindings,
      ],
      inputs: { controller, funder: label.predicted.addresses.fpcFunder, signer: signer?.identity ?? { ...authority } },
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
          delta: { allowlist: label.predicted.addresses.fpcFunder, controller },
        };
      }
      const pointer = await readRegistrationController(context.client, label.inputs.nameRegistry);
      if (environmentBindings.length && BigInt(pointer) === 0n) {
        return {
          state: null,
          complete: false,
          recoveryAfter: environmentBindings,
          recoveryStates: [ready],
          delta: { allowlist: label.predicted.addresses.fpcFunder, controller },
        };
      }
      const current = await read();
      const status = {
        ...current,
        controller: current.controller.toLowerCase(),
        domainOwner: current.domainOwner.toLowerCase(),
      };
      const matches = status.controller.toLowerCase() === controller && status.domainOwner.toLowerCase() === address;
      return {
        state: { ...status },
        complete: matches && status.allowlisted,
        ...(!matches ? { blocked: 'The registration controller or domain owner differs from desired state.' } : {}),
        delta: { allowlist: label.predicted.addresses.fpcFunder, controller },
      };
    },
    apply: async () => {
      if (signer) {
        await addBeneficiary(signer.wallet, context.client, controller, label.predicted.addresses.fpcFunder);
        return;
      }
      await runKms('apply');
    },
  });
}
