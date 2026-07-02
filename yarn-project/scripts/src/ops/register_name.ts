import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  type DomainAuthArg,
  OxideAccountAbi,
  type PackedUserOperation,
  type UserArg,
  buildUserOp,
  encodeExecuteBatch,
  encodeUserOpSignature,
  encodeUserSignup,
  getAccountNonce,
  getAuthKeys,
  packedUserOperationSchema,
  predictAccountAddressLocally,
  readUserAddress,
  userOpToJson,
} from '@oxide/l1-contracts';

import 'dotenv/config';
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';

import { deriveBootstrapKey, deriveR1Key, deriveStealthKey } from '../lib/account_keys.js';
import * as accountStore from '../lib/account_store.js';
import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { EnvState } from '../lib/env_state.js';
import { webAuthnSign } from '../lib/webauthn.js';

/**
 * Register `<alias>.<envDomain>` for an existing account:
 *   1. derive a secp256k1 bootstrap key from the account's master secret,
 *   2. have account-service deploy the smart account, then install its P-256 WebAuthn (r1) key with a
 *      sponsored UserOp signed by the bootstrap k1 key (which retires that key),
 *   3. get the domain owner's NameClaim, build the Registry `userSignup` as an `account.execute`
 *      UserOp, have the paymaster sponsor it, r1/WebAuthn-sign it, and submit via the bundler.
 *
 * Idempotent at each on-chain step (skips the deploy/key install if already done, skips the register
 * if the name already resolves to this account).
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
  const account = predictAccountAddressLocally(factory, bootstrap.address);
  log(`L1 smart account: ${account}`);

  // 3. Deploy the account if it has no code. The service returns the unmined tx hash; wait for it here,
  // since the steps below read the account and submit a UserOp from it.
  const code = await publicClient.getCode({ address: account });
  if (code === undefined || code === '0x') {
    log('  requesting account deploy from account-service...');
    const res = (await postJson(`${base}/bundler/deploy`, { bootstrap: bootstrap.address })) as {
      account: Address;
      deployTxHash?: Hex;
    };
    if (res.deployTxHash) {
      const receipt = await publicClient.waitForTransactionReceipt({ hash: res.deployTxHash });
      if (receipt.status !== 'success') {
        throw new Error(`deploy tx ${res.deployTxHash} reverted.`);
      }
      log(`  deployed ${res.account} (tx ${res.deployTxHash}).`);
    } else {
      log('  account already deployed.');
    }
  } else {
    log('  account already deployed.');
  }

  // 4. Install the r1 key unless one is already registered. The bootstrap k1 key signs this UserOp
  // like any other; executing it hands control to the r1 key for good.
  if ((await getAuthKeys(publicClient, account)).length > 0) {
    log('  r1 key already installed — skipping.');
  } else {
    log('  installing r1 key (k1-signed UserOp)...');
    const addKeyCall = encodeFunctionData({ abi: OxideAccountAbi, functionName: 'addAuthKey', args: [r1Key, '0x'] });
    const txHash = await sponsorSignAndBundle(
      base,
      publicClient,
      entryPoint,
      account,
      encodeExecuteBatch([{ target: account, value: 0n, data: addKeyCall }]),
      hash => bootstrap.sign({ hash }),
    );
    if ((await getAuthKeys(publicClient, account)).length === 0) {
      throw new Error(`bundle tx ${txHash} mined but no r1 key registered — the addAuthKey reverted.`);
    }
    log(`  r1 key installed (tx ${txHash}).`);
  }

  // 5. Register the name (idempotent).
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

  // 6. Domain owner authorizes the account to claim the name.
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

  // 7. Build the Registry userSignup as a UserOp the account executes, r1/WebAuthn-sign it, submit it.
  const userArg: UserArg = {
    nameHash,
    l2Address: stored.address.toString() as Hex,
    rollupVersion,
    stealthPublicKey: stealth.publicKey,
    resolver: privateKeyToAccount(recordOwnerKey as Hex).address,
  };
  const txHash = await sponsorSignAndBundle(
    base,
    publicClient,
    entryPoint,
    account,
    encodeExecuteBatch([{ target: registry as Address, value: 0n, data: encodeUserSignup(userArg, domainAuth) }]),
    hash => encodeUserOpSignature(0n, webAuthnSign(r1Scalar, hash)),
  );
  // The EntryPoint swallows a UserOp's execution revert (the handleOps tx still succeeds), so confirm
  // the record actually landed rather than trusting the tx receipt alone.
  const owner = await readUserAddress(publicClient, registry as Address, nameHash);
  if (owner.toLowerCase() !== account.toLowerCase()) {
    throw new Error(`bundle tx ${txHash} mined but '${name}' did not register — the userSignup reverted.`);
  }
  log(`registered '${name}' → ${account} (tx ${txHash}).`);
}

/**
 * Runs `callData` as a sponsored UserOp from `account`: paymaster sponsorship, `signUserOp` over the
 * sponsored userOpHash, bundler submission, then waits for inclusion. Returns the bundle tx hash.
 */
async function sponsorSignAndBundle(
  base: string,
  publicClient: PublicClient,
  entryPoint: Address,
  account: Address,
  callData: Hex,
  signUserOp: (userOpHash: Hex) => Hex | Promise<Hex>,
): Promise<Hex> {
  const nonce = await getAccountNonce(publicClient, entryPoint, account);
  const userOp = buildUserOp({ sender: account, nonce, callData });
  const sponsored = (await postJson(`${base}/paymaster/sponsor`, { userOp: userOpToJson(userOp) })) as {
    userOp: Record<string, string>;
    userOpHash: Hex;
  };
  const sponsoredOp = packedUserOperationSchema.parse(sponsored.userOp) as PackedUserOperation;
  sponsoredOp.signature = await signUserOp(sponsored.userOpHash);
  const bundled = (await postJson(`${base}/bundler/bundle`, { userOp: userOpToJson(sponsoredOp) })) as { txHash: Hex };
  const receipt = await publicClient.waitForTransactionReceipt({ hash: bundled.txHash });
  if (receipt.status !== 'success') {
    throw new Error(`bundle tx ${bundled.txHash} reverted — UserOp validation failed.`);
  }
  return bundled.txHash;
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
