import { Fr } from '@aztec-labs/aztec.js/fields';

import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { NameSchema, readDesiredEnvironment } from './desired/spec.js';

/** The SSM surface `seedLabel` uses; a test passes an in-memory stand-in. */
export type SeedSsm = Pick<SSMClient, 'send'>;

/** One label secret: where it lives and how the deployment spec references it. */
export interface SeededSecret {
  name: string;
  version: string;
  created: boolean;
}

export interface SeededLabel {
  relayer: SeededSecret & { address: string };
  operator: SeededSecret & { salt: string };
  resolver: SeededSecret & { salt: string };
}

/**
 * Creates the secrets a new label needs, as SecureString parameters under `/oxide/<env>/versions/<label>/`: the relayer
 * L1 key, and the L2 operator and resolver account secrets as JSON `{secret, salt}`. A parameter that exists is kept,
 * never overwritten, so a rerun is safe and a live key never rotates.
 */
export async function seedLabel(ssm: SeedSsm, env: string, label: string): Promise<SeededLabel> {
  if (!NameSchema.safeParse(label).success) {
    throw new Error(`${label} is not a label name that a deployment spec accepts.`);
  }
  const prefix = `/oxide/${env}/versions/${label}`;
  const ensure = async (name: string, create: () => string): Promise<SeededSecret & { value: string }> => {
    try {
      const { Parameter } = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      return { name, version: String(Parameter!.Version), created: false, value: Parameter!.Value! };
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ParameterNotFound') {
        throw error;
      }
    }
    const value = create();
    const { Version } = await ssm.send(
      new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: false }),
    );
    return { name, version: String(Version), created: true, value };
  };
  const account = () => JSON.stringify({ secret: Fr.random().toString(), salt: Fr.random().toString() });
  const { value: relayerKey, ...relayer } = await ensure(`${prefix}/relayer-key`, () => generatePrivateKey());
  const { value: operatorSecret, ...operator } = await ensure(`${prefix}/l2-operator-account-secret`, account);
  const { value: resolverSecret, ...resolver } = await ensure(`${prefix}/l2-resolver-account-secret`, account);
  return {
    relayer: { ...relayer, address: privateKeyToAccount(relayerKey as `0x${string}`).address.toLowerCase() },
    operator: { ...operator, salt: (JSON.parse(operatorSecret) as { salt: string }).salt },
    resolver: { ...resolver, salt: (JSON.parse(resolverSecret) as { salt: string }).salt },
  };
}

/**
 * `deploy/deploy seed-label --env <env> --label <label> [--file <desired.json>] [--profile <aws profile>]`. The region
 * and the account come from the deployment spec, and the command refuses credentials for another account.
 */
export async function seedLabelCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      env: { type: 'string' },
      label: { type: 'string' },
      file: { type: 'string' },
      profile: { type: 'string' },
    },
  });
  if (!values.env || !values.label) {
    throw new Error('Usage: deploy/deploy seed-label --env <env> --label <label> [--file <f>] [--profile <p>]');
  }
  const { spec } = readDesiredEnvironment(values.file ?? path.resolve('deployments', `${values.env}.json`));
  if (spec.environment !== values.env) {
    throw new Error('The desired-state file selects another environment.');
  }
  const config = { region: spec.aws.region, credentials: cliCredentialProvider(values.profile) };
  const sts = new STSClient(config);
  const identity = await sts.send(new GetCallerIdentityCommand({})).finally(() => sts.destroy());
  if (identity.Account !== spec.aws.accountId) {
    throw new Error(
      `AWS credentials select account ${identity.Account}, but desired state selects ${spec.aws.accountId}.`,
    );
  }
  const ssm = new SSMClient(config);
  try {
    const seeded = await seedLabel(ssm, spec.environment, values.label);
    for (const secret of [seeded.relayer, seeded.operator, seeded.resolver]) {
      console.error(`${secret.created ? 'created' : 'kept'} ${secret.name} (version ${secret.version})`);
    }
    const key = (secret: SeededSecret, jsonField?: string) => ({
      service: 'ssm',
      name: secret.name,
      version: secret.version,
      ...(jsonField ? { jsonField } : {}),
    });
    console.log(
      JSON.stringify(
        {
          relayer: { signer: { address: seeded.relayer.address, key: key(seeded.relayer) } },
          operator: { key: key(seeded.operator, 'secret'), salt: seeded.operator.salt },
          resolver: { key: key(seeded.resolver, 'secret'), salt: seeded.resolver.salt },
        },
        null,
        2,
      ),
    );
    console.error(`Fund the relayer ${seeded.relayer.address} on L1, then put these references in the label.`);
  } finally {
    ssm.destroy();
  }
}
