import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

/** The Aztec node URL of `rollupVersion` from the deploy parameters under `prefix`. */
export async function readNodeUrl(prefix: string, rollupVersion: string): Promise<string> {
  const name = `${prefix}/l2/${rollupVersion}/L2_AZTEC_NODE_URL`;
  const value = (await new SSMClient({}).send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
  if (!value) {
    throw new Error(`The parameter ${name} has no value`);
  }
  return value;
}
