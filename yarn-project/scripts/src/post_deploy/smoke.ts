import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { TxHash } from '@aztec/stdlib/tx';

import { TestERC20Abi } from '@oxide/l1-contracts';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';

import type { StepOpts } from '../deploy/cli_args.js';
import * as accountStore from '../lib/account_store.js';
import {
  type DeployEnv,
  hydrateProcessEnvFor,
  isAwsEnv,
  parseEnvFlag,
  parseStringFlag,
  readDevL2AccountAddress,
  readDevL2AccountSecret,
} from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { requireEnv } from '../lib/env.js';
import { profileFor } from '../lib/env_profile.js';
import type { EnvRegistry } from '../lib/env_registry.js';
import { setupContext } from '../lib/setup.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { driveUntilL1ToL2Ready } from '../lib/wait_l1_to_l2.js';

/**
 * Post-deploy smoke for one version. Verifies the just-deployed portal end-to-end:
 *
 *   1. `GET /health` on the TEE proxy returns 200.
 *   2. Deposit on L1 to the version's operator account through the new portal, see it reflected in
 *      `balance_of` on L2, then spend it with a TEE-signed self-transfer. A successful transfer proves
 *      the live enclave holds the key the portal registered — i.e. the deployed enclave is the attested one.
 *
 * Invocation:
 *   --env dev --version v4
 *       resolves the whole tuple + enclave URL from /oxide/<env>/versions/v4/* via hydrate.
 *   --env local --version v4 --portal 0x… --l2-token 0x… --token 0x… --nitro-validator 0x… --tee-url …
 *       (or --env-registry-url <url> to look up versions.v4.current).
 */

const DEFAULT_AMOUNT = 1000n;
const HEALTH_CHECK_TIMEOUT_MS = 30_000;
const L1_L2_MESSAGE_TIMEOUT_SEC = 30 * 60;

interface DeploymentTuple {
  portal: string;
  l2Token: string;
  token: string;
  nitroValidator: string;
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error('Missing required --version flag (e.g. --version v4).');
  }

  let alias: string;
  let tuple: DeploymentTuple;
  if (isAwsEnv(env)) {
    console.log(`--env ${env}: hydrating version '${version}' from SSM + Secrets Manager...`);
    await hydrateProcessEnvFor(env, version);
    // hydrate exported the version outputs + shared handles into process.env.
    tuple = {
      portal: requireEnv('PORTAL_ADDRESS'),
      l2Token: requireEnv('L2_TOKEN_ADDRESS'),
      token: requireEnv('TOKEN_ADDRESS'),
      nitroValidator: requireEnv('NITRO_VALIDATOR_ADDRESS'),
    };
    alias = `operator-${version}`;
  } else {
    tuple = await resolveDeploymentTuple(version);
    alias = 'operator';
  }

  console.log(`Resolved deployment tuple for ${version}:`);
  console.log(`  portal:         ${tuple.portal}`);
  console.log(`  l2Token:        ${tuple.l2Token}`);
  console.log(`  token:          ${tuple.token}`);
  console.log(`  nitroValidator: ${tuple.nitroValidator}`);
  process.env.PORTAL_ADDRESS = tuple.portal;
  process.env.L2_TOKEN_ADDRESS = tuple.l2Token;
  process.env.TOKEN_ADDRESS = tuple.token;
  process.env.NITRO_VALIDATOR_ADDRESS = tuple.nitroValidator;

  const teeUrl = parseStringFlag(process.argv, 'tee-url') ?? process.env.TEE_ENCLAVE_HTTP_URL;
  if (!teeUrl) {
    throw new Error(
      'Missing TEE enclave URL. For the AWS envs it comes from /oxide/<env>/versions/<version>/enclave-url; ' +
        'otherwise pass --tee-url http://<host-ip>:8080/rpc or export TEE_ENCLAVE_HTTP_URL.',
    );
  }
  process.env.TEE_ENCLAVE_HTTP_URL = teeUrl;
  const healthUrl = deriveHealthUrl(teeUrl);
  console.log(`Enclave RPC:    ${teeUrl}`);
  console.log(`Enclave health: ${healthUrl}`);

  // The L2 operator account is the same one `ensure_l2_account` pinned in version SSM. Mirror it
  // into .accounts/ so setupContext's standard load path picks it up. Idempotent.
  if (isAwsEnv(env)) {
    await mirrorOperatorFromSsm(env, version, alias);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Check 1: /health 200
  // ──────────────────────────────────────────────────────────────────────
  console.log('\n[1/2] proxy /health...');
  await fetchOk(healthUrl, HEALTH_CHECK_TIMEOUT_MS);
  console.log('  /health 200 OK');

  // ──────────────────────────────────────────────────────────────────────
  // Set up context (loads operator, registers L2 contract, builds L1 client + portal handle, and
  // connects the TEE signer — which itself validates the on-chain binding + PCR0 approval).
  // ──────────────────────────────────────────────────────────────────────
  const profile = profileFor(env);
  const { node, wallet, paymentMethod, accounts, teeSigner, l1Client, portal, l2Token } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
    feePayment: profile.feePayment,
  });
  const operator = accounts[alias];
  const tokenAddr = tuple.token as `0x${string}`;
  const amount = DEFAULT_AMOUNT;

  // ──────────────────────────────────────────────────────────────────────
  // Check 2: deposit → transfer → balance
  // ──────────────────────────────────────────────────────────────────────
  console.log(`\n[2/2] deposit → transfer → balance (amount=${amount})...`);

  if (profile.l1Token === 'deploy-test') {
    console.log(`  Minting ${amount} to ${l1Client.account.address}`);
    await l1Client.waitForTransactionReceipt({
      hash: await l1Client.writeContract({
        address: tokenAddr,
        abi: TestERC20Abi,
        functionName: 'mint',
        args: [l1Client.account.address, amount],
      }),
    });
  } else {
    // A seeded underlying (e.g. BOLD) is not mintable — the deployer must be funded out of band.
    const held = (await l1Client.readContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [l1Client.account.address],
    })) as bigint;
    if (held < amount) {
      throw new Error(
        `deployer ${l1Client.account.address} holds ${held} of the seeded token ${tokenAddr} but the smoke ` +
          `deposit needs ${amount}. Fund it out of band and re-run 09-smoke.`,
      );
    }
    console.log(`  Seeded token balance OK: ${held} (need ${amount}).`);
  }

  console.log(`  Approving portal ${portal.address} for ${amount}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'approve',
      args: [portal.address.toString(), amount],
    }),
  });

  console.log(`  Depositing ${amount} on L1 → ${operator.address}`);
  const sharedSecretSalt = Fr.random();
  const {
    receipt: depositReceipt,
    txHash: depositTxHash,
    event: depositEvent,
  } = await l1Ops.deposit(portal, { recipient: operator.address, amount, sharedSecretSalt }, { waitForReceipt: true });
  console.log(`    deposit tx: ${depositTxHash} (block ${depositReceipt!.blockNumber})`);
  if (!depositEvent) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  const { leafIndex: messageLeafIndex, messageKey } = depositEvent;

  console.log('  Waiting for L1→L2 message to become consumable...');
  await driveUntilL1ToL2Ready(node, wallet, paymentMethod, messageKey, {
    timeoutSeconds: L1_L2_MESSAGE_TIMEOUT_SEC,
    selfDrive: profile.selfDrivesL2Blocks,
  });

  console.log('  Storing the deposit hint in the PXE...');
  const balanceBefore = await balanceOf(l2Token, operator.address);
  await l2Token.methods
    // eslint-disable-next-line camelcase
    .store_unclaimed_deposit(messageLeafIndex, amount, operator.address, { shared_secret_salt: sharedSecretSalt })
    .simulate({ from: operator.address });

  const balanceAfterStore = await balanceOf(l2Token, operator.address);
  const storeDelta = balanceAfterStore - balanceBefore;
  if (storeDelta !== amount) {
    throw new Error(
      `Stored-deposit balance delta ${storeDelta} ≠ deposited ${amount} (before=${balanceBefore} after=${balanceAfterStore}).`,
    );
  }
  console.log(`  Stored deposit counts toward balance: ${balanceBefore} → ${balanceAfterStore} (Δ${storeDelta})`);

  console.log('  Transferring on L2 (real proof, spending deposit)...');
  const { receipt: transferReceipt } = await l2Ops.submit({ wallet, node, paymentMethod }, operator.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [{ kind: 'transfer', from: operator.address, to: operator.address, amount }],
    resolveClaimantMetadata: () => buildSpendMetadataFor(alias, TxHash.zero()),
  });
  console.log(`    transfer tx: ${transferReceipt.txHash.toString()} (block ${transferReceipt.blockNumber})`);

  const balanceAfterTransfer = await balanceOf(l2Token, operator.address);
  if (balanceAfterTransfer !== balanceAfterStore) {
    throw new Error(
      `Self-transfer should conserve balance: ${balanceAfterStore} → ${balanceAfterTransfer} (expected unchanged).`,
    );
  }
  console.log(`  Balance OK after transfer: ${balanceAfterTransfer}`);

  console.log('\nAll checks passed.');
  console.log(
    `Smoke passed for ${version}: deposit → store → transfer (lazy claim) round-trip against ${tuple.portal}.`,
  );
}

async function balanceOf(
  l2Token: Awaited<ReturnType<typeof setupContext>>['l2Token'],
  owner: AztecAddress,
): Promise<bigint> {
  const { result } = await l2Token.methods.balance_of(owner).simulate({ from: owner });
  return result as bigint;
}

async function fetchOk(url: string, timeoutMs: number): Promise<void> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) {
      throw new Error(`${url} returned HTTP ${res.status}`);
    }
    const body = (await res.text()).trim();
    if (!body.includes('OK')) {
      throw new Error(`${url} body did not contain 'OK': ${body.slice(0, 80)}`);
    }
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') {
      throw new Error(`${url} did not respond within ${timeoutMs}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function deriveHealthUrl(rpcUrl: string): string {
  // The proxy listens on the same host:port for /rpc + /health. Strip the trailing path component
  // and append /health rather than templating a separate flag — keeps the local-run UX simple.
  try {
    const u = new URL(rpcUrl);
    u.pathname = '/health';
    u.search = '';
    return u.toString();
  } catch {
    throw new Error(`Invalid tee-url: ${rpcUrl}`);
  }
}

/** Local/non-hydrate tuple resolution: CLI flags win; --env-registry-url looks up versions.<version>.current. */
async function resolveDeploymentTuple(version: string): Promise<DeploymentTuple> {
  const portal = parseStringFlag(process.argv, 'portal');
  const l2Token = parseStringFlag(process.argv, 'l2-token');
  const token = parseStringFlag(process.argv, 'token');
  const nitroValidator = parseStringFlag(process.argv, 'nitro-validator');
  if (portal && l2Token && token && nitroValidator) {
    return { portal, l2Token, token, nitroValidator };
  }

  const envRegistryUrl = parseStringFlag(process.argv, 'env-registry-url');
  if (!envRegistryUrl) {
    throw new Error(
      'Missing deployment tuple. Pass --portal / --l2-token / --token / --nitro-validator, ' +
        'or --env-registry-url <url> to look up versions.<version>.current.',
    );
  }
  const res = await fetch(envRegistryUrl, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`env-registry fetch ${envRegistryUrl} returned HTTP ${res.status}`);
  }
  // portal + l2Token are per-version; token + nitroValidator are env-wide and live in `shared`.
  const body = (await res.json()) as Partial<EnvRegistry>;
  const current = body.versions?.[version]?.current;
  if (!current) {
    throw new Error(`env-registry has no versions.${version}.current entry (checked ${envRegistryUrl}).`);
  }
  const resolved = {
    portal: current.portal,
    l2Token: current.l2Token,
    token: body.shared?.token,
    nitroValidator: body.shared?.nitroValidator,
  };
  for (const [field, value] of Object.entries(resolved)) {
    if (!value) {
      const where = field === 'token' || field === 'nitroValidator' ? 'shared' : `versions.${version}.current`;
      throw new Error(`env-registry ${where} missing required field '${field}' (checked ${envRegistryUrl}).`);
    }
  }
  return resolved as DeploymentTuple;
}

async function mirrorOperatorFromSsm(env: DeployEnv, version: string, alias: string): Promise<void> {
  const [address, secret] = await Promise.all([
    readDevL2AccountAddress(env, version, 'operator'),
    readDevL2AccountSecret(env, version, 'operator'),
  ]);
  if (!address || !secret) {
    throw new Error(
      `SSM has no cached L2 operator for ${version}. Run the 04-register step ` +
        `(deploy/deploy --only 04-register --version ${version}, or deploy:ensure-l2-account --env dev --version ${version}) first.`,
    );
  }
  // Overwrite any stale local file — SSM is the source of truth.
  accountStore.save(
    alias,
    Fr.fromHexString(secret.secret),
    Fr.fromHexString(secret.salt),
    AztecAddress.fromStringUnsafe(address),
  );
  console.log(`Mirrored SSM-cached operator → .accounts/${alias}.json (${address}).`);
}

runAsScript(import.meta.url, run);
