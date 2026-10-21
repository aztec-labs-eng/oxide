import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';

/**
 * The Aztec node URL of `rollupVersion`: `<prefix>/l2/<rollupVersion>/L2_AZTEC_NODE_URL`, or `<prefix>/AZTEC_NODE_URL`
 * when that parameter does not exist. The caller must check the rollup version of the node.
 */
export async function readNodeUrl(
  ssm: Pick<SSMClient, 'send'>,
  prefix: string,
  rollupVersion: string,
): Promise<string> {
  const names = [`${prefix}/l2/${rollupVersion}/L2_AZTEC_NODE_URL`, `${prefix}/AZTEC_NODE_URL`];
  for (const name of names) {
    const value = await readParameter(ssm, name);
    if (value) {
      return value;
    }
  }
  throw new Error(`The parameters ${names.join(' and ')} have no value`);
}

async function readParameter(ssm: Pick<SSMClient, 'send'>, name: string): Promise<string | undefined> {
  try {
    return (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
  } catch (error) {
    if ((error as { name?: string }).name === 'ParameterNotFound') {
      return undefined;
    }
    throw error;
  }
}
