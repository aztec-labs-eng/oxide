import { createKmsAccount } from '@aztec-labs-eng/kms-signer';
import type { LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/**
 * The one place a deploy step turns "the deployer" into something it can sign or compare with.
 *
 * There are two ways to reach the deployer — the KMS key `infra/keys` provisions, and the raw
 * `portal-deployer-key` secret — and they are different addresses. So a step that picks the wrong
 * one does not fail, it deploys as a second identity: the env-level contracts end up owned by one
 * address and the version's by the other, each funding guard checks only its own, and the split is
 * visible on chain long before it is visible in a log. Routing every site through here is what keeps
 * one environment to one deployer.
 *
 * `env.ts`'s `l1Account()` is the same decision for the hydrated path, where the handles arrive as
 * environment variables rather than as a state object.
 */

/**
 * What both `DeploymentEnvState` and `VersionState` provide. Structural on purpose: the two classes
 * are scoped differently and share no base, but they publish the same three reads.
 */
export interface DeployerKeySource {
  signingKeyArn(id: string): Promise<string | undefined>;
  signingKeyAddress(id: string): Promise<string | undefined>;
  deployerKey(): Promise<string>;
}

/**
 * The deployer as a signer. KMS when provisioned, the raw key otherwise — both paths stay until the
 * whole estate has moved, so an env without `infra/keys` applied still deploys.
 *
 * The published address is asserted against the one the key derives, inside `createKmsAccount`. That
 * matters because KMS returns only (r, s): the recovery id is found by matching the derived address,
 * so a mismatched key yields a well-formed signature that recovers to somebody else rather than an
 * error.
 */
export async function deployerAccount(state: DeployerKeySource): Promise<LocalAccount> {
  const keyId = await state.signingKeyArn('deployer');
  if (!keyId) {
    return privateKeyToAccount((await state.deployerKey()) as `0x${string}`);
  }
  return await createKmsAccount({
    keyId,
    region: process.env.AWS_REGION ?? 'us-east-1',
    expectedAddress: (await state.signingKeyAddress('deployer')) as `0x${string}` | undefined,
  });
}

/**
 * The deployer's address, for banners, funding guards and `--sender`. Reads the published address
 * when there is one, so a caller that only needs the address never fetches a key — and never has to
 * know which of the two the signing path would have chosen.
 */
export async function deployerAddress(state: DeployerKeySource): Promise<string> {
  return (await state.signingKeyAddress('deployer')) ?? (await deployerAccount(state)).address;
}
