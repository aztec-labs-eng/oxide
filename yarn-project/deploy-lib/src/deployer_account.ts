import { KMSClient } from '@aws-sdk/client-kms';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { createKmsAccount, resolveRegion } from '@aztec-labs-eng/kms-signer';
import type { LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { cliCredentialProvider } from './credentials.js';

export interface SigningKeySource {
  signingKeyArn(id: string): Promise<string | undefined>;
  signingKeyAddress(id: string): Promise<string | undefined>;
  signingKeySignerRoleArn(id: string): Promise<string | undefined>;
}

export interface DeployerKeySource extends SigningKeySource {
  deployerKey(): Promise<string>;
}

export async function signingAccount(
  state: SigningKeySource,
  id: string,
  rawKey: () => Promise<string>,
): Promise<LocalAccount> {
  const keyId = await state.signingKeyArn(id);
  if (!keyId) {
    return privateKeyToAccount((await rawKey()) as `0x${string}`);
  }
  const region = resolveRegion(keyId, process.env.AWS_REGION ?? 'us-east-1');
  const signerRoleArn = await state.signingKeySignerRoleArn(id);
  // Always inject the KMS client: the package's fallback resolves credentials through the SDK default
  // chain, which diverges from the CLI's on SSO — every other deploy-lib client resolves through the CLI.
  return await createKmsAccount({
    keyId,
    region,
    client: signerRoleArn
      ? await signerRoleClient(signerRoleArn, region, id)
      : new KMSClient({ region, credentials: cliCredentialProvider() }),
    expectedAddress: (await state.signingKeyAddress(id)) as `0x${string}` | undefined,
  });
}

async function signerRoleClient(roleArn: string, region: string, id: string): Promise<KMSClient> {
  const sts = new STSClient({ region, credentials: cliCredentialProvider() });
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

export async function signingAddress(
  state: SigningKeySource,
  id: string,
  rawKey: () => Promise<string>,
): Promise<string> {
  return (await state.signingKeyAddress(id)) ?? (await signingAccount(state, id, rawKey)).address;
}

export function deployerAccount(state: DeployerKeySource): Promise<LocalAccount> {
  return signingAccount(state, 'deployer', () => state.deployerKey());
}

export function deployerAddress(state: DeployerKeySource): Promise<string> {
  return signingAddress(state, 'deployer', () => state.deployerKey());
}
