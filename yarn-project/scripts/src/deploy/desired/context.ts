import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { getPublicClient, makeL1HttpTransport } from '@aztec-labs/ethereum/client';

import { type CredentialProvider, cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { type Hex, type PublicClient, type WalletClient, createWalletClient, parseGwei } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';

import { predictEnvironment } from './environment_contracts.js';
import { digest } from './plan.js';
import { type ResolvedSecret, publicError, readSecret } from './secrets.js';
import type { DesiredEnvironment, EnvironmentContracts, SecretRef } from './spec.js';

export interface DesiredContext {
  spec: DesiredEnvironment;
  contracts: EnvironmentContracts;
  pendingOperations: Set<string>;
  publicError: (error: unknown) => Promise<Error>;
  credentials: CredentialProvider;
  awsProfile?: string;
  secret: (ref: SecretRef) => Promise<ResolvedSecret>;
  signer: (input: DesiredEnvironment['l1']['deployer']) => Promise<{
    identity: { address: string; key: ResolvedSecret['identity'] };
    wallet: WalletClient;
    account: PrivateKeyAccount;
  }>;
  client: PublicClient;
  rpc: ResolvedSecret;
  aws: { secrets: SecretsManagerClient; ssm: SSMClient };
}

export async function createDesiredContext(spec: DesiredEnvironment, profile?: string): Promise<DesiredContext> {
  const credentials: CredentialProvider = cliCredentialProvider(profile);
  const config = { region: spec.aws.region, credentials };
  const sts = new STSClient(config);
  const identity = await sts.send(new GetCallerIdentityCommand({})).finally(() => sts.destroy());
  if (identity.Account !== spec.aws.accountId) {
    throw new Error(
      `AWS credentials select account ${identity.Account}, but desired state selects ${spec.aws.accountId}.`,
    );
  }
  const clients = { secrets: new SecretsManagerClient(config), ssm: new SSMClient(config) };
  const secrets = new Map<string, Promise<ResolvedSecret>>();
  const secret = (ref: SecretRef): Promise<ResolvedSecret> => {
    const key = digest(ref);
    let result = secrets.get(key);
    if (!result) {
      result = readSecret(ref, clients);
      secrets.set(key, result);
    }
    return result;
  };
  const rpc = await secret(spec.l1.rpc);
  const client = getPublicClient({ l1RpcUrls: [rpc.value()], l1ChainId: Number(spec.l1.chainId) });
  try {
    if (String(await client.getChainId()) !== spec.l1.chainId) {
      throw new Error('The L1 RPC does not serve the desired chain.');
    }
  } catch (error) {
    clients.secrets.destroy();
    clients.ssm.destroy();
    throw publicError(error, [rpc]);
  }
  const signer = async (input: DesiredEnvironment['l1']['deployer']) => {
    const key = await secret(input.key);
    if (!/^0x[0-9a-fA-F]{64}$/.test(key.value())) {
      throw new Error(`The signer reference ${input.key.name} is not a private key.`);
    }
    let account: PrivateKeyAccount;
    try {
      account = privateKeyToAccount(key.value() as Hex);
    } catch {
      throw new Error(`Secret reference ${input.key.name} is not a valid signing key.`);
    }
    if (account.address.toLowerCase() !== input.address) {
      throw new Error(`The signer reference ${input.key.name} does not derive ${input.address}.`);
    }
    const chain = createEthereumChain([rpc.value()], Number(spec.l1.chainId)).chainInfo;
    const wallet = createWalletClient({
      account,
      chain,
      transport: makeL1HttpTransport([rpc.value()]),
    });
    if (spec.l1.priorityFeeGwei) {
      chain.fees = { ...chain.fees, defaultPriorityFee: parseGwei(spec.l1.priorityFeeGwei) };
    }
    return { identity: { address: input.address, key: key.identity }, wallet, account };
  };
  return {
    spec,
    contracts: 'mode' in spec.contracts ? predictEnvironment(spec).contracts : spec.contracts,
    pendingOperations: new Set(),
    credentials,
    awsProfile: profile,
    secret,
    signer,
    client,
    rpc,
    aws: clients,
    publicError: async error =>
      publicError(
        error,
        (await Promise.allSettled([...secrets.values()])).flatMap(r => (r.status === 'fulfilled' ? [r.value] : [])),
      ),
  };
}
