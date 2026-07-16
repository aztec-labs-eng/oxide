import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  DUMMY_K1_SIGNATURE,
  type DomainAuthArg,
  type PackedUserOperation,
  type UserArg,
  buildUserOp,
  bytes32Schema,
  dummyR1Signature,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  encodeUserSignup,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  packedUserOperationSchema,
  predictAccountAddressLocally,
  readUserAddress,
  signK1UserOpHash,
  userOpToJson,
} from '@oxide/l1-contracts';

import 'dotenv/config';
import { type Address, type Hex, type PublicClient, createPublicClient, getAddress, http, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';
import { z } from 'zod';

import { deriveBootstrapKey, deriveR1Key, deriveStealthKey } from '../lib/account_keys.js';
import * as accountStore from '../lib/account_store.js';
import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { EnvState } from '../lib/env_state.js';
import { retryUntilConsistent } from '../lib/poll_consistency.js';
import { webAuthnSign } from '../lib/webauthn.js';

/**
 * Register `<alias>.<envDomain>` for an existing account:
 *   1. derive a secp256k1 bootstrap key from the account's master secret,
 *   2. deploy the smart account and install its P-256 WebAuthn (r1) key in a single sponsored UserOp —
 *      ERC-4337 `initCode` deploys the account, the batch installs the key, and the bootstrap k1 key
 *      signs (which retires that key),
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

  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env deploy first.');
  }
  const registry = getAddress(contracts.registry);
  const factory = getAddress(contracts.accountFactory);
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

  // 6. Build the Registry userSignup as a UserOp the account executes, r1/WebAuthn-sign it, submit it.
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
    encodeExecuteBatch([{ target: registry, value: 0n, data: encodeUserSignup(userArg, domainAuth) }]),
    dummyR1Signature(0n),
    hash => encodeR1UserOpSignature(0n, webAuthnSign(r1Scalar, hash)),
  );
  await retryUntilConsistent(async () => {
    const owner = await readUserAddress(publicClient, registry, nameHash);
    if (owner.toLowerCase() !== account.toLowerCase()) {
      throw new Error(`tx ${txHash} landed but '${name}' did not register — the userSignup reverted.`);
    }
  });
  log(`registered '${name}' → ${account} (tx ${txHash}).`);
}

// The op fields a sponsorship fixes; the account signs over all of them (Pimlico mode re-prices the gas ones).
const sponsorshipSchema = packedUserOperationSchema.pick({
  accountGasLimits: true,
  preVerificationGas: true,
  gasFees: true,
  paymasterAndData: true,
});
const bundleSchema = z.object({ userOpHash: bytes32Schema });
const receiptSchema = z.object({ receipt: z.object({ txHash: bytes32Schema, success: z.boolean() }).nullable() });

const RECEIPT_POLL_MS = 2_000;
const RECEIPT_TIMEOUT_MS = 180_000;

/**
 * Runs `callData` as a sponsored UserOp from `account`, deploying it first when `initCode` is given.
 * `dummySignature` must match the shape of what `signUserOp` will produce — sponsorship estimates gas by
 * simulating with it. Returns the L1 tx hash the op landed in.
 */
async function sponsorSignAndBundle(
  base: string,
  publicClient: PublicClient,
  entryPoint: Address,
  account: Address,
  callData: Hex,
  dummySignature: Hex,
  signUserOp: (userOpHash: Hex) => Hex | Promise<Hex>,
  initCode?: Hex,
): Promise<Hex> {
  const nonce = await getAccountNonce(publicClient, entryPoint, account);
  const userOp = buildUserOp({ sender: account, nonce, callData, initCode, signature: dummySignature });

  const sponsorship = sponsorshipSchema.parse(
    await postJson(`${base}/paymaster/sponsor`, { userOp: userOpToJson(userOp) }),
  );
  const sponsoredOp: PackedUserOperation = { ...userOp, ...sponsorship };
  sponsoredOp.signature = await signUserOp(await getUserOpHash(publicClient, entryPoint, sponsoredOp));

  const { userOpHash } = bundleSchema.parse(
    await postJson(`${base}/bundler/bundle`, { userOp: userOpToJson(sponsoredOp) }),
  );
  const receipt = await waitForUserOpReceipt(base, userOpHash);
  if (!receipt.success) {
    throw new Error(`userOp ${userOpHash} reverted (tx ${receipt.txHash}).`);
  }
  // The bundler reports the op mined from its own node's view, so we check again.
  await publicClient.waitForTransactionReceipt({ hash: receipt.txHash, timeout: RECEIPT_TIMEOUT_MS });
  return receipt.txHash;
}

/** Polls the bundler until the op lands. */
async function waitForUserOpReceipt(base: string, userOpHash: Hex): Promise<{ txHash: Hex; success: boolean }> {
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { receipt } = receiptSchema.parse(await postJson(`${base}/bundler/receipt`, { userOpHash }));
    if (receipt) {
      return receipt;
    }
    await new Promise(resolve => setTimeout(resolve, RECEIPT_POLL_MS));
  }
  throw new Error(`userOp ${userOpHash} not included within ${RECEIPT_TIMEOUT_MS / 1000}s.`);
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
