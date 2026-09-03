import { getSchnorrAccountContractAddress } from '@aztec/accounts/schnorr';
import { createEthereumChain } from '@aztec/ethereum/chain';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import {
  dummyR1Signature,
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  encodeUpdateL2Address,
  getUserRecord,
  hasUserRecord,
  predictAccountAddressLocally,
  readAccountMetadataRegistry,
} from '@oxide/l1-contracts';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import 'dotenv/config';
import { type Address, type Hex, createPublicClient, getAddress, http } from 'viem';

import { deriveBootstrapKey, deriveR1Key } from '../lib/account_keys.js';
import { runAsScript } from '../lib/entrypoint.js';
import { retryUntilConsistent } from '../lib/poll_consistency.js';
import { getJson, requireRollupVersion, sponsorSignAndBundle } from '../lib/user_op.js';
import { webAuthnSign } from '../lib/webauthn.js';
import { ensureAccountDeployedSponsored } from './sponsored_fpc.js';

/**
 * Move a registered account to a new rollup version:
 *   1. re-derive the L2 address from the stored secret+salt (it changes when the aztec version bumps
 *      the account contract class) and rewrite `.accounts/<alias>.json`,
 *   2. deploy the account contract at that address on the rollup `AZTEC_NODE_URL` serves, bridging it
 *      fee juice to pay for its own deploy (skipped when already initialized),
 *   3. call the AccountMetadataRegistry's `updateL2Address(user, address, rollupVersion)` from the account's L1 smart
 *      account as a sponsored, r1/WebAuthn-signed UserOp.
 *
 * Requires a prior `ops:register-name` (the smart account and metadata record must exist). Idempotent:
 * exits before the L2 deploy and L1 update when the metadata record already matches.
 *
 *   ops:upgrade-account --deployment-env dev --alias alice
 */
export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const positional = process.argv[2]?.startsWith('--') ? undefined : process.argv[2];
  const alias = parseStringFlag(process.argv, 'alias') ?? positional;
  if (!alias) {
    throw new Error('usage: ops:upgrade-account --deployment-env <name> --alias <alias>');
  }

  const stored = accountStore.load(alias);
  const rollupVersion = requireRollupVersion();

  // 1. Re-derive the L2 address under the current account contract class and persist it.
  const newAddress = await getSchnorrAccountContractAddress(
    deriveSchnorrSigningKey(stored.secret),
    stored.salt,
    stored.secret,
  );
  if (newAddress.equals(stored.address)) {
    log(`'${alias}': L2 address unchanged (${newAddress.toString()}).`);
  } else {
    accountStore.save(alias, stored.secret, stored.salt, newAddress);
    log(`'${alias}': ${stored.address.toString()} -> ${newAddress.toString()} (rewrote .accounts/${alias}.json).`);
  }
  const l2Address = newAddress.toString() as Hex;

  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env deploy first.');
  }
  const nameRegistry = getAddress(contracts.nameRegistry);
  const factory = getAddress(contracts.accountFactory);
  const accountServiceUrl = await state.accountServiceUrl();
  if (!accountServiceUrl) {
    throw new Error('no account-service URL recorded — run the deployment-env 04-services step first.');
  }
  const [chainId, l1RpcUrl] = await Promise.all([state.chainId(), state.l1RpcUrl()]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const base = accountServiceUrl.replace(/\/$/, '');

  // 2. Locate the L1 smart account (same derivation as register-name) and its metadata record.
  const bootstrap = deriveBootstrapKey(stored.secret);
  const { scalar: r1Scalar } = deriveR1Key(stored.secret);
  const account = predictAccountAddressLocally(factory, bootstrap.address);
  const registry = await readAccountMetadataRegistry(publicClient, nameRegistry);
  if (!(await hasUserRecord(publicClient, registry, account))) {
    throw new Error(`smart account ${account} has no AccountMetadataRegistry record — run ops:register-name first.`);
  }
  const user = await getUserRecord(publicClient, registry, account);
  if (user.l2Address.toLowerCase() === l2Address.toLowerCase() && user.rollupVersion === rollupVersion) {
    log(`AccountMetadataRegistry already at l2=${l2Address} rollupVersion=${rollupVersion} — done.`);
    return;
  }

  // 3. Make sure the account contract is live at the new address before pointing the record at it.
  // Runs on every non-idempotent pass (not just when the address changed) so a rerun after a failed
  // deploy still deploys instead of skipping straight to the record update.
  const ctx = await setupContext({});
  if (BigInt(ctx.info.rollupVersion) !== rollupVersion) {
    throw new Error(
      `node serves rollupVersion ${ctx.info.rollupVersion} but ROLLUP_VERSION=${rollupVersion} — check scripts/.env.`,
    );
  }
  const l2Account = await ctx.wallet.createSchnorrAccount(
    stored.secret,
    stored.salt,
    deriveSchnorrSigningKey(stored.secret),
  );
  if (!l2Account.address.equals(newAddress)) {
    throw new Error(
      `wallet derives ${l2Account.address.toString()} but the recomputed address is ${l2Address} — derivation drift.`,
    );
  }
  await ensureAccountDeployedSponsored(alias, l2Account, ctx.wallet, ctx.node);

  // 4. account.execute(updateL2Address) as a sponsored, r1-signed UserOp.
  log(
    `updating AccountMetadataRegistry: l2 ${user.l2Address} -> ${l2Address}, rollupVersion ${user.rollupVersion} -> ${rollupVersion}...`,
  );
  const info = (await getJson(`${base}/bundler/info`)) as { entryPoint: Address };
  const entryPoint = getAddress(info.entryPoint);
  const txHash = await sponsorSignAndBundle(
    base,
    publicClient,
    entryPoint,
    account,
    encodeExecuteBatch([
      { target: registry, value: 0n, data: encodeUpdateL2Address(account, l2Address, rollupVersion) },
    ]),
    dummyR1Signature(0n),
    hash => encodeR1UserOpSignature(0n, webAuthnSign(r1Scalar, hash)),
  );
  await retryUntilConsistent(async () => {
    const after = await getUserRecord(publicClient, registry, account);
    if (after.l2Address.toLowerCase() !== l2Address.toLowerCase() || after.rollupVersion !== rollupVersion) {
      throw new Error(`tx ${txHash} landed but the AccountMetadataRegistry record did not update.`);
    }
  });
  log(`upgraded '${alias}' → l2=${l2Address} rollupVersion=${rollupVersion} (tx ${txHash}).`);
}

function log(msg: string): void {
  console.error(msg);
}

runAsScript(import.meta.url, run);
