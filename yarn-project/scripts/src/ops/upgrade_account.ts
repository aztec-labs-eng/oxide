import { createEthereumChain } from '@aztec/ethereum/chain';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import * as env from '@oxide/deploy-lib/env.js';
import { getPasskeyTestAccountData } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import {
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  encodeUpdateL2Address,
  getUserRecord,
  hasUserRecord,
  predictAccountAddressLocally,
  readAccountMetadataRegistry,
} from '@oxide/l1-contracts';

import 'dotenv/config';
import { type Hex, createPublicClient, createWalletClient, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { deriveBootstrapKey, deriveR1Key } from '../lib/account_keys.js';
import { runAsScript } from '../lib/entrypoint.js';
import { liveDeployment } from '../lib/live_deployment.js';
import { retryUntilConsistent } from '../lib/poll_consistency.js';
import { fundSignAndBundle, requireRollupVersion } from '../lib/user_op.js';
import { webAuthnSign } from '../lib/webauthn.js';
import { ensureAccountDeployedSponsored } from './sponsored_fpc.js';

/**
 * Move a registered account to a new rollup version:
 *   1. re-derive the L2 address from the stored secret+salt (it changes when the aztec version bumps
 *      the account contract class) and rewrite `.accounts/<alias>.json`,
 *   2. deploy the account contract at that address on the rollup `AZTEC_NODE_URL` serves, bridging it
 *      fee juice to pay for its own deploy (skipped when already initialized),
 *   3. call the AccountMetadataRegistry's `updateL2Address(user, address, rollupVersion)` from the account's L1 smart
 *      account as an r1/WebAuthn-signed UserOp. `L1_PRIVATE_KEY` funds the op's gas and bundles it.
 *
 * Requires a prior `ops:register-name` (the smart account and metadata record must exist). Idempotent:
 * exits before the L2 deploy and L1 update when the metadata record already matches.
 *
 * The contracts and endpoints come from the published manifest entry the ENS record selects; `--label` picks an entry
 * instead.
 *
 *   ops:upgrade-account --deployment-env staging --alias alice [--label v11]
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
  const { address: newAddress } = await getPasskeyTestAccountData(stored.secret, stored.salt);
  if (newAddress.equals(stored.address)) {
    log(`'${alias}': L2 address unchanged (${newAddress.toString()}).`);
  } else {
    accountStore.save(alias, stored.secret, stored.salt, newAddress);
    log(`'${alias}': ${stored.address.toString()} -> ${newAddress.toString()} (rewrote .accounts/${alias}.json).`);
  }
  const l2Address = newAddress.toString() as Hex;

  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const [chainId, l1RpcUrl] = await Promise.all([state.chainId(), state.l1RpcUrl()]);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const bundler = createWalletClient({
    account: privateKeyToAccount(env.l1PrivateKey()),
    chain,
    transport: http(l1RpcUrl),
  });

  const live = await liveDeployment(deploymentEnv, publicClient, parseStringFlag(process.argv, 'label'));
  const nameRegistry = getAddress(live.nameRegistry);
  const factory = getAddress(live.accountFactory);
  const entryPoint = getAddress(live.entryPoint);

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
  const l2Account = await ctx.wallet.createPasskeyTestAccount(stored.secret, stored.salt);
  if (!l2Account.address.equals(newAddress)) {
    throw new Error(
      `wallet derives ${l2Account.address.toString()} but the recomputed address is ${l2Address} — derivation drift.`,
    );
  }
  await ensureAccountDeployedSponsored(alias, l2Account, ctx.wallet, ctx.node);

  // 4. account.execute(updateL2Address) as an r1-signed UserOp.
  log(
    `updating AccountMetadataRegistry: l2 ${user.l2Address} -> ${l2Address}, rollupVersion ${user.rollupVersion} -> ${rollupVersion}...`,
  );
  const txHash = await fundSignAndBundle(
    bundler,
    publicClient,
    entryPoint,
    account,
    encodeExecuteBatch([
      { target: registry, value: 0n, data: encodeUpdateL2Address(account, l2Address, rollupVersion) },
    ]),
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
