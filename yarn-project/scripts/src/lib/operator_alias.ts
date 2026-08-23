import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import type { Env } from '@oxide/deploy-lib/env.js';
import type { L2AccountRole, L2AccountStore } from '@oxide/deploy-lib/state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

/**
 * Mirror a version's SSM-pinned L2 operator into `.accounts/operator-<version>.json` and return the
 * alias, so `setupContext`'s standard load path picks up the exact account `ensure_l2_account`
 * provisioned and bridged fee juice to.
 *
 * Without this a step would generate a fresh keypair under the same alias and bridge a second time —
 * two operator accounts for one version, only one of which the registrar and the fee-juice alarm
 * know about. SSM is the source of truth, so a stale local file is overwritten. Idempotent.
 */
export async function mirrorOperatorFromSsm(env: Env, version: string): Promise<string> {
  const alias = `operator-${version}`;
  try {
    await mirrorL2AccountFromStore(VersionState.forEnv(env, version), 'operator', alias);
  } catch {
    throw new Error(
      `SSM has no cached L2 operator for ${version}. Run the fleet-launch step ` +
        `(deploy/version --env ${env} --only fleet-launch --version ${version}, or ` +
        `deploy:ensure-l2-account --env ${env} --version ${version}) first.`,
    );
  }
  return alias;
}

/** The scope-agnostic mirror: any {@link L2AccountStore} that has provisioned `role` can be loaded this way. */
export async function mirrorL2AccountFromStore<R extends L2AccountRole>(
  store: L2AccountStore<R>,
  role: R,
  alias: string,
): Promise<void> {
  const [address, secret] = await Promise.all([store.getL2AccountAddress(role), store.getL2AccountSecret(role)]);
  if (!address || !secret) {
    throw new Error(`SSM ${store.l2AccountParam(role)} has no cached L2 ${role} account.`);
  }
  accountStore.save(
    alias,
    Fr.fromHexString(secret.secret),
    Fr.fromHexString(secret.salt),
    AztecAddress.fromStringUnsafe(address),
  );
  console.log(`Mirrored SSM-cached ${role} → .accounts/${alias}.json (${address}).`);
}
