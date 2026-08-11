import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import {
  type DeploymentEnv,
  readDevL2AccountAddress,
  readDevL2AccountSecret,
} from '@oxide/deploy-lib/deployment_env.js';

/**
 * Mirror a version's SSM-pinned L2 operator into `.accounts/operator-<version>.json` and return the
 * alias, so `setupContext`'s standard load path picks up the exact account `ensure_l2_account`
 * provisioned and bridged fee juice to.
 *
 * Without this a step would generate a fresh keypair under the same alias and bridge a second time —
 * two operator accounts for one version, only one of which the registrar and the fee-juice alarm
 * know about. SSM is the source of truth, so a stale local file is overwritten. Idempotent.
 */
export async function mirrorOperatorFromSsm(deploymentEnv: DeploymentEnv, version: string): Promise<string> {
  const alias = `operator-${version}`;
  const [address, secret] = await Promise.all([
    readDevL2AccountAddress(deploymentEnv, version, 'operator'),
    readDevL2AccountSecret(deploymentEnv, version, 'operator'),
  ]);
  if (!address || !secret) {
    throw new Error(
      `SSM has no cached L2 operator for ${version}. Run the 04-register step ` +
        `(deploy/deploy --deployment-env ${deploymentEnv} --only 04-register --version ${version}, or ` +
        `deploy:ensure-l2-account --deployment-env ${deploymentEnv} --version ${version}) first.`,
    );
  }
  accountStore.save(
    alias,
    Fr.fromHexString(secret.secret),
    Fr.fromHexString(secret.salt),
    AztecAddress.fromStringUnsafe(address),
  );
  console.log(`Mirrored SSM-cached operator → .accounts/${alias}.json (${address}).`);
  return alias;
}
