import { KMSClient } from '@aws-sdk/client-kms';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { createKmsAccount } from '@aztec-labs-eng/kms-signer';
import type { LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/**
 * The one place a deploy step turns a manifest key id into something it can sign or compare with.
 *
 * There are two ways to reach any of these identities — the KMS key the `30-keys` bootstrap stack
 * provisions, and the raw Secrets Manager key — and they are different addresses. So a step that
 * picks the wrong one does not fail, it acts as a second identity: X * contracts end up owned by one address and the version's by the other, each funding guard checks
 * only its own, and the split is visible on chain long before it is visible in a log. Routing every
 * site through here is what keeps one environment to one identity per key.
 *
 * `config.ts`'s `l1Account()` is the same decision for the hydrated path, where the handles arrive as
 * environment variables rather than as a state object.
 */

/**
 * The two handle reads `30-keys` publishes. Structural on purpose: `ResolverState` and
 * `VersionState` are scoped differently and share no base, but they publish the same pair.
 */
export interface SigningKeySource {
  signingKeyArn(id: string): Promise<string | undefined>;
  signingKeyAddress(id: string): Promise<string | undefined>;
  signingKeySignerRoleArn(id: string): Promise<string | undefined>;
}

/** A `SigningKeySource` that also holds the deployer's raw-key fallback. */
export interface DeployerKeySource extends SigningKeySource {
  deployerKey(): Promise<string>;
}

/**
 * A manifest key as a signer. KMS when provisioned, the raw key otherwise — both paths stay until
 * the whole estate has moved, so an env without `30-keys` applied still deploys.
 *
 * The published address is asserted against the one the key derives, inside `createKmsAccount`. That
 * matters because KMS returns only (r, s): the recovery id is found by matching the derived address,
 * so a mismatched key yields a well-formed signature that recovers to somebody else rather than an
 * error.
 */
export async function signingAccount(
  state: SigningKeySource,
  id: string,
  rawKey: () => Promise<string>,
): Promise<LocalAccount> {
  const keyId = await state.signingKeyArn(id);
  if (!keyId) {
    return privateKeyToAccount((await rawKey()) as `0x${string}`);
  }
  const region = process.env.AWS_REGION ?? 'us-east-1';
  const signerRoleArn = await state.signingKeySignerRoleArn(id);
  return await createKmsAccount({
    keyId,
    region,
    client: signerRoleArn ? await signerRoleClient(signerRoleArn, region, id) : undefined,
    expectedAddress: (await state.signingKeyAddress(id)) as `0x${string}` | undefined,
  });
}

/**
 * A KMS client on the key's declared signer role. Scoped to this client alone, never exported to the run: the
 * signer role is deliberately narrow and is denied the SSM reads the same step makes before it signs.
 */
async function signerRoleClient(roleArn: string, region: string, id: string): Promise<KMSClient> {
  const sts = new STSClient({ region });
  const { Credentials: c } = await sts.send(
    new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: `oxide-deploy-${id}`.slice(0, 64) }),
  );
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
    throw new Error(`assuming ${roleArn} to sign with '${id}' returned no credentials.`);
  }
  return new KMSClient({
    region,
    credentials: {
      accessKeyId: c.AccessKeyId,
      secretAccessKey: c.SecretAccessKey,
      sessionToken: c.SessionToken,
      expiration: c.Expiration,
    },
  });
}

/**
 * A manifest key's address, for banners, funding guards and `--sender`. Reads the published address
 * when there is one, so a caller that only needs the address never fetches a key — and never has to
 * know which of the two the signing path would have chosen.
 */
export async function signingAddress(
  state: SigningKeySource,
  id: string,
  rawKey: () => Promise<string>,
): Promise<string> {
  return (await state.signingKeyAddress(id)) ?? (await signingAccount(state, id, rawKey)).address;
}

/** The deployer as a signer — the `deployer` manifest key, falling back to `portal-deployer-key`. */
export function deployerAccount(state: DeployerKeySource): Promise<LocalAccount> {
  return signingAccount(state, 'deployer', () => state.deployerKey());
}

/** The deployer's address. */
export function deployerAddress(state: DeployerKeySource): Promise<string> {
  return signingAddress(state, 'deployer', () => state.deployerKey());
}
