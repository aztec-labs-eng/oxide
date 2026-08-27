import { createEthereumChain } from '@aztec/ethereum/chain';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import {
  DUMMY_K1_SIGNATURE,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeExecuteBatch,
  getAuthKeys,
  predictAccountAddressLocally,
  readUserAddress,
  signK1UserOpHash,
} from '@oxide/l1-contracts';

import 'dotenv/config';
import { type Address, createPublicClient, getAddress, http, zeroAddress } from 'viem';
import { namehash } from 'viem/ens';

import { deriveBootstrapKey, deriveR1Key } from '../lib/account_keys.js';
import { runAsScript } from '../lib/entrypoint.js';
import { retryUntilConsistent } from '../lib/poll_consistency.js';
import { getJson, sponsorSignAndBundle } from '../lib/user_op.js';

/**
 * Register `<alias>.<envDomain>` for an existing account:
 *   1. derive a secp256k1 bootstrap key from the account's master secret,
 *   2. deploy the smart account and install its P-256 WebAuthn (r1) key in a single sponsored UserOp —
 *      ERC-4337 `initCode` deploys the account, the batch installs the key, and the bootstrap k1 key
 *      signs (which retires that key),
 *   3. register the name. The free `userSignup` path was removed — the AccountRegistry only creates records through
 *      `registerUser`, driven by the RegistrationController on a funded registration SIPA — so this step currently
 *      fails with a pointer to that flow. TODO(benesjan): rewire this script to registration-by-deposit.
 *
 * Idempotent at each on-chain step (skips the deploy/key install if already done, skips the register
 * if the name already resolves to this account).
 *
 *   ops:register-name --deployment-env dev --alias alice
 */
export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const positional = process.argv[2]?.startsWith('--') ? undefined : process.argv[2];
  const alias = parseStringFlag(process.argv, 'alias') ?? positional;
  if (!alias) {
    throw new Error('usage: ops:register-name --deployment-env <name> --alias <alias>');
  }

  const stored = accountStore.load(alias);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env deploy first.');
  }
  const registry = getAddress(contracts.accountRegistry);
  const factory = getAddress(contracts.accountFactory);
  const accountServiceUrl = await state.accountServiceUrl();
  if (!accountServiceUrl) {
    throw new Error('no account-service URL recorded — run the deployment-env 04-services step first.');
  }
  const [ensDomain, chainId, l1RpcUrl] = await Promise.all([state.ensDomain(), state.chainId(), state.l1RpcUrl()]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const base = accountServiceUrl.replace(/\/$/, '');

  // 1. Derive the account's keys from its master secret.
  const bootstrap = deriveBootstrapKey(stored.secret);
  const { key: r1Key } = deriveR1Key(stored.secret);
  log(`account '${alias}': L2=${stored.address.toString()} bootstrap-k1=${bootstrap.address}`);

  // 2. Predict the smart-account address.
  const info = (await getJson(`${base}/bundler/info`)) as { entryPoint: Address };
  const entryPoint = getAddress(info.entryPoint);
  const account = predictAccountAddressLocally(factory, bootstrap.address);
  log(`L1 smart account: ${account}`);

  // 3. Deploy the account and install the r1 key in one sponsored UserOp: `initCode` deploys the account
  // during validation, the batch installs the key, and the bootstrap k1 key signs; executing it hands
  // control to the r1 key for good. A prior partial run may have left the account deployed but keyless —
  // then the same op goes without initCode.
  const code = await publicClient.getCode({ address: account });
  const deployed = code !== undefined && code !== '0x';
  if (deployed && (await getAuthKeys(publicClient, account)).length > 0) {
    log('  account deployed and r1 key installed — skipping.');
  } else {
    log(
      deployed
        ? '  installing r1 key (k1-signed UserOp)...'
        : '  deploying account + installing r1 key (k1-signed UserOp)...',
    );
    const txHash = await sponsorSignAndBundle(
      base,
      publicClient,
      entryPoint,
      account,
      encodeExecuteBatch([{ target: account, value: 0n, data: encodeAddAuthKey(r1Key, '0x') }]),
      DUMMY_K1_SIGNATURE,
      hash => signK1UserOpHash(bootstrap, hash),
      deployed ? undefined : encodeAccountInitCode(factory, bootstrap.address),
    );
    await retryUntilConsistent(async () => {
      if ((await getAuthKeys(publicClient, account)).length === 0) {
        throw new Error(`tx ${txHash} landed but no r1 key registered.`);
      }
    });
    log(`  r1 key installed (tx ${txHash}).`);
  }

  // 4. Register the name (idempotent).
  const name = `${alias}.${ensDomain}`;
  const nameHash = namehash(name);
  const existing = await readUserAddress(publicClient, registry, nameHash);
  if (existing.toLowerCase() === account.toLowerCase()) {
    log(`'${name}' already registered to ${account} — done.`);
    return;
  }
  if (existing !== zeroAddress) {
    throw new Error(`'${name}' is already registered to a different account (${existing}).`);
  }

  // TODO(benesjan): the free `userSignup` path was removed; names are now registered only through
  // `RegistrationController.register`, driven by a funded registration SIPA. Rewire this step to the
  // registration-by-deposit flow (see e2e_deposit_relayer_submission.test.ts for a driver of that rail).
  throw new Error(
    `cannot register '${name}': direct signup was removed from AccountRegistry — registration goes through the ` +
      `RegistrationController on a funded registration SIPA, which this script does not drive yet.`,
  );
}

function log(msg: string): void {
  console.error(msg);
}

runAsScript(import.meta.url, run);
