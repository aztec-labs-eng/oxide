import { getSchnorrAccountContractAddress } from '@aztec/accounts/schnorr';
import { Fr } from '@aztec/aztec.js/fields';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { EnvState } from './env_state.js';
import type { DeployEnv } from './state.js';

/**
 * Derives the resolver l2 account from secret and salt.
 */
export async function deriveResolverL2Address(env: DeployEnv): Promise<string> {
  const { secret, salt } = await EnvState.forEnv(env).resolverL2Account();
  const l2Secret = Fr.fromString(secret);
  return (
    await getSchnorrAccountContractAddress(deriveSchnorrSigningKey(l2Secret), Fr.fromString(salt), l2Secret)
  ).toString();
}
