import { getSchnorrAccountContractAddress } from '@aztec/accounts/schnorr';
import { Fr } from '@aztec/aztec.js/fields';

import { EnvState } from './env_state.js';
import type { DeployEnv } from './state.js';

/**
 * Derives the resolver l2 account from secret and salt.
 */
export async function deriveResolverL2Address(env: DeployEnv): Promise<string> {
  const { secret, salt } = await EnvState.forEnv(env).resolverL2Account();
  return (await getSchnorrAccountContractAddress(Fr.fromString(secret), Fr.fromString(salt))).toString();
}
