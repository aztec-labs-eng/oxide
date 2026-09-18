import { addBeneficiary, readDomainOwner, readIsBeneficiary, readRegistrationController } from '@oxide/l1-contracts';

import type { Address, PublicClient, WalletClient } from 'viem';

export interface FunderAllowlist {
  controller: Address;
  domainOwner: Address;
  allowlisted: boolean;
}

export async function readFunderAllowlist(
  publicClient: PublicClient,
  nameRegistry: Address,
  fpcFunder: Address,
): Promise<FunderAllowlist> {
  const controller = await readRegistrationController(publicClient, nameRegistry);
  const [domainOwner, allowlisted] = await Promise.all([
    readDomainOwner(publicClient, nameRegistry),
    readIsBeneficiary(publicClient, controller, fpcFunder),
  ]);
  return { controller, domainOwner, allowlisted };
}

export function addBeneficiaryCall(a: { controller: Address; fpcFunder: Address; domainOwner: Address }): string {
  return (
    `RegistrationController ${a.controller} must allowlist the FPC funder ${a.fpcFunder}. ` +
    `The call is addBeneficiary(${a.fpcFunder}) and only NameRegistry.domainOwner ${a.domainOwner} may send it:\n` +
    `  cast send ${a.controller} 'addBeneficiary(address)' ${a.fpcFunder} --rpc-url <l1 rpc> <signer of ${a.domainOwner}>`
  );
}

export async function assertFunderAllowlisted(
  publicClient: PublicClient,
  a: { nameRegistry: Address; fpcFunder: Address; version: string },
): Promise<FunderAllowlist> {
  const allowlist = await readFunderAllowlist(publicClient, a.nameRegistry, a.fpcFunder);
  if (allowlist.allowlisted) {
    return allowlist;
  }
  throw new Error(
    `05-manifest: the FPC funder of '${a.version}' is not a registration-fee beneficiary, so a registration ` +
      `would pay another beneficiary. ${addBeneficiaryCall({ ...allowlist, fpcFunder: a.fpcFunder })}`,
  );
}

export type FunderAllowlistOutcome = 'allowlisted' | 'added' | 'printed' | 'failed';

export async function allowlistFunder(a: {
  publicClient: PublicClient;
  nameRegistry: Address;
  fpcFunder: Address;
  hotDomainOwner: () => Promise<{ address: Address; walletClient: WalletClient }>;
  log: (line: string) => void;
}): Promise<FunderAllowlistOutcome> {
  let call =
    `read NameRegistry ${a.nameRegistry}.registrationController() and .domainOwner(), then send ` +
    `addBeneficiary(${a.fpcFunder}) on that controller as that domain owner`;
  try {
    const { controller, domainOwner, allowlisted } = await readFunderAllowlist(
      a.publicClient,
      a.nameRegistry,
      a.fpcFunder,
    );
    call = addBeneficiaryCall({ controller, fpcFunder: a.fpcFunder, domainOwner });
    if (allowlisted) {
      a.log(`FPC funder ${a.fpcFunder} is a registration-fee beneficiary on ${controller}.`);
      return 'allowlisted';
    }
    const hot = await a.hotDomainOwner();
    if (hot.address.toLowerCase() !== domainOwner.toLowerCase()) {
      a.log(`NameRegistry.domainOwner is ${domainOwner}, not the hot key ${hot.address}. ${call}`);
      return 'printed';
    }
    if ((await a.publicClient.getBalance({ address: hot.address })) === 0n) {
      a.log(`The hot domain owner ${hot.address} holds no gas. Fund it and re-run 01-l1, or: ${call}`);
      return 'printed';
    }
    a.log(`Allowlisting FPC funder ${a.fpcFunder} on ${controller} as domainOwner ${hot.address}...`);
    await addBeneficiary(hot.walletClient, a.publicClient, controller, a.fpcFunder);
    a.log(`FPC funder ${a.fpcFunder} is now a registration-fee beneficiary on ${controller}.`);
    return 'added';
  } catch (err: unknown) {
    a.log(
      `WARNING: could not allowlist the FPC funder: ${(err as Error).message}. The portal is deployed and ` +
        `05-manifest refuses to publish until this is done. ${call}`,
    );
    return 'failed';
  }
}
