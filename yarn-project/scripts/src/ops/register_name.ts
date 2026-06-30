import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  type DomainAuthArg,
  type PackedUserOperation,
  type UserArg,
  buildUpgradeDigest,
  buildUserOp,
  encodeExecuteBatch,
  encodeUserOpSignature,
  encodeUserSignup,
  getAccountNonce,
  isUpgraded,
  packedUserOperationSchema,
  predictAccountAddress,
  readUserAddress,
  userOpToJson,
} from '@oxide/l1-contracts';

import 'dotenv/config';
import { type Address, type Hex, createPublicClient, getAddress, http, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';

import { deriveBootstrapKey, deriveR1Key, deriveStealthKey } from '../lib/account_keys.js';
import * as accountStore from '../lib/account_store.js';
import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { EnvState } from '../lib/env_state.js';
import { bytes32, webAuthnSign } from '../lib/webauthn.js';

/**
 * Register `<alias>.<envDomain>` for an existing account, running the full ERC-4337 dance against the
 * env's account-service:
 *   1. derive a secp256k1 bootstrap key from the account's master secret,
 *   2. have account-service deploy the smart account + upgrade it to a P-256 WebAuthn (r1) key
 *      (k1-signed handover); store r1 + the stealth key in the account JSON,
 *   3. get the domain owner's NameClaim, build the Registry `userSignup` as an `account.execute`
 *      UserOp, have the paymaster sponsor it, r1/WebAuthn-sign it, and submit via the bundler.
 *
 * Idempotent at each on-chain step (skips the upgrade if already upgraded, skips the register if the
 * name already resolves to this account).
 *
 *   ops:register-name --env dev --alias alice
 */
export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`register-name: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const positional = process.argv[2]?.startsWith('--') ? undefined : process.argv[2];
  const alias = parseStringFlag(process.argv, 'alias') ?? positional;
  if (!alias) {
    throw new Error('usage: ops:register-name --env <env> --alias <alias>');
  }

  const stored = accountStore.load(alias);
  const state = EnvState.forEnv(env);

  const registry = await state.getRegistry();
  if (!registry) {
    throw new Error('no env Registry recorded — run the env deploy first.');
  }
  const accountServiceUrl = await state.accountServiceUrl();
  if (!accountServiceUrl) {
    throw new Error('no account-service URL recorded — run the env 04-services step first.');
  }
  const [ensDomain, chainId, l1RpcUrl, recordOwnerKey] = await Promise.all([
    state.ensDomain(),
    state.chainId(),
    state.l1RpcUrl(),
    state.resolverRecordOwnerKey(),
  ]);
  const rollupVersion = requireRollupVersion();

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const base = accountServiceUrl.replace(/\/$/, '');

  // 1. Derive the account's keys from its master secret.
  const bootstrap = deriveBootstrapKey(stored.secret);
  const { scalar: r1Scalar, key: r1Key } = deriveR1Key(stored.secret);
  const stealth = deriveStealthKey(stored.secret);
  log(`account '${alias}': L2=${stored.address.toString()} bootstrap-k1=${bootstrap.address}`);

  // 2. Resolve the factory + entryPoint the service uses, predict the smart-account address.
  const info = (await getJson(`${base}/bundler/info`)) as { factory: Address; entryPoint: Address };
  const factory = getAddress(info.factory);
  const entryPoint = getAddress(info.entryPoint);
  const account = await predictAccountAddress(publicClient, factory, bootstrap.address);
  log(`L1 smart account: ${account}`);

  // 3. Bootstrap (deploy + upgrade to r1) unless already upgraded. `isUpgraded` reads the account
  // contract, so only call it once the account has code — on a first run the predicted address is
  // still empty.
  const code = await publicClient.getCode({ address: account });
  const deployed = code !== undefined && code !== '0x';
  if (deployed && (await isUpgraded(publicClient, account))) {
    log('  already deployed + upgraded to r1 — skipping bootstrap.');
  } else {
    const upgradeDigest = buildUpgradeDigest(Number(chainId), account, r1Key, '0x');
    const upgradeSignature = await bootstrap.signMessage({ message: { raw: upgradeDigest } });
    log('  requesting bootstrap (deploy + r1 upgrade) from account-service...');
    const res = (await postJson(`${base}/bundler/bootstrap`, {
      bootstrap: bootstrap.address,
      r1Key,
      metadata: '0x',
      upgradeSignature,
    })) as { account: Address; deployed: boolean; upgradeTxHash: Hex };
    log(`  bootstrapped ${res.account} (deployed=${res.deployed}, upgradeTx=${res.upgradeTxHash})`);
    // The bundler returns the upgrade tx hash without mining it; wait for it so the r1 key is active
    // before we sign the userSignup UserOp with it.
    const upgradeReceipt = await publicClient.waitForTransactionReceipt({ hash: res.upgradeTxHash });
    if (upgradeReceipt.status !== 'success') {
      throw new Error(`bootstrap upgrade tx ${res.upgradeTxHash} reverted.`);
    }
    log('  upgrade confirmed.');
  }
  accountStore.update(alias, {
    l1Account: account,
    r1: { secret: bytes32(r1Scalar), qx: r1Key.qx, qy: r1Key.qy },
    stealthSecret: bytes32(stealth.scalar),
  });
  log(`  stored r1 + stealth key in .accounts/${alias}.json`);

  // 4. Register the name (idempotent).
  const name = `${alias}.${ensDomain}`;
  const nameHash = namehash(name);
  const existing = await readUserAddress(publicClient, registry as Address, nameHash);
  if (existing.toLowerCase() === account.toLowerCase()) {
    log(`'${name}' already registered to ${account} — done.`);
    return;
  }
  if (existing !== zeroAddress) {
    throw new Error(`'${name}' is already registered to a different account (${existing}).`);
  }

  // 5. Domain owner authorizes the account to claim the name.
  log(`registering '${name}' (nameHash=${nameHash})...`);
  const claim = (await postJson(`${base}/domain/sign`, { nameHash, userAddress: account })) as {
    signature: Hex;
    nonce: string;
    deadline: string;
  };
  const domainAuth: DomainAuthArg = {
    nonce: BigInt(claim.nonce),
    deadline: BigInt(claim.deadline),
    signature: claim.signature,
  };
  log(`  domain owner authorized the claim (deadline=${claim.deadline}).`);

  // 6. Build the Registry userSignup as a UserOp the account executes.
  const userArg: UserArg = {
    nameHash,
    l2Address: stored.address.toString() as Hex,
    rollupVersion,
    stealthPublicKey: stealth.publicKey,
    resolver: privateKeyToAccount(recordOwnerKey as Hex).address,
  };
  const callData = encodeExecuteBatch([
    { target: registry as Address, value: 0n, data: encodeUserSignup(userArg, domainAuth) },
  ]);
  const nonce = await getAccountNonce(publicClient, entryPoint, account);
  const userOp = buildUserOp({ sender: account, nonce, callData });

  // 7. Paymaster sponsors it (fills + signs paymasterAndData, returns the hash to sign).
  log('  requesting paymaster sponsorship...');
  const sponsored = (await postJson(`${base}/paymaster/sponsor`, { userOp: userOpToJson(userOp) })) as {
    userOp: Record<string, string>;
    userOpHash: Hex;
  };
  const sponsoredOp = packedUserOperationSchema.parse(sponsored.userOp) as PackedUserOperation;

  // 8. r1 WebAuthn-signs the sponsored UserOp hash, then the bundler submits it.
  sponsoredOp.signature = encodeUserOpSignature(0n, webAuthnSign(r1Scalar, sponsored.userOpHash));
  log('  r1 WebAuthn-signed the UserOp; submitting to the bundler...');
  const bundled = (await postJson(`${base}/bundler/bundle`, { userOp: userOpToJson(sponsoredOp) })) as { txHash: Hex };
  const receipt = await publicClient.waitForTransactionReceipt({ hash: bundled.txHash });
  if (receipt.status !== 'success') {
    throw new Error(`bundle tx ${bundled.txHash} reverted — UserOp validation failed.`);
  }
  // The EntryPoint swallows a UserOp's execution revert (the handleOps tx still succeeds), so confirm
  // the record actually landed rather than trusting the tx receipt alone.
  const owner = await readUserAddress(publicClient, registry as Address, nameHash);
  if (owner.toLowerCase() !== account.toLowerCase()) {
    throw new Error(`bundle tx ${bundled.txHash} mined but '${name}' did not register — the userSignup reverted.`);
  }
  log(`registered '${name}' → ${account} (tx ${bundled.txHash}).`);
}

function requireRollupVersion(): bigint {
  const v = process.env.ROLLUP_VERSION;
  if (!v) {
    throw new Error('ROLLUP_VERSION is not set (add it to scripts/.env) — it binds the name to the rollup.');
  }
  return BigInt(v);
}

function log(msg: string): void {
  console.error(msg);
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`GET ${url} → ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`POST ${url} → ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

runAsScript(import.meta.url, run);
