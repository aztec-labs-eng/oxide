import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { TestERC20Abi } from '@aztec/l1-artifacts';

import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import { parseCoseSign1, parseNitroPayload } from '@oxide/tee-attestation/nitro_attestation/parsers.js';

import * as accountStore from '../lib/account_store.js';
import {
  hydrateProcessEnvForDev,
  parseEnvFlag,
  parseStringFlag,
  readDevL2OperatorAddress,
  readDevL2OperatorSecret,
} from '../lib/aws_env.js';
import { setupContext } from '../lib/setup.js';

/**
 * Post-deploy smoke for cd-dev. Verifies the just-deployed bridge end-to-end:
 *
 *   1. `GET /health` on the TEE proxy returns 200.
 *   2. A deposit → claim round-trip against the new portal lands on the operator
 *      account on L2, and `balance_of_private` returns the deposited amount.
 *   3. The enclave's attestation document carries a fresh timestamp (≤ `--max-attestation-age-min`
 *      old, default 5 minutes). A stale doc would suggest the enclave is wedged or returning a
 *      cached attestation — both invalidate the freshness guarantee the bridge relies on.
 *
 * Exit code nonzero on any failure; the calling workflow uses the exit code as the signal.
 *
 * Invocation:
 *
 *   yarn workspace @oxide/scripts smoke --env dev --tag dev-2026.05.19 \
 *     --portal 0x… --l2-token 0x… --token 0x… --tee-url http://<host-ip>:8080/rpc
 *
 * In cd-dev, `--portal` / `--l2-token` / `--token` / `--tee-url` are passed from upstream job
 * outputs. Locally a developer can fetch the same tuple from the env-registry JSON
 * (`https://<env-registry-cf>/dev.json`) — `--env-registry-url` does that lookup automatically
 * given a `--tag`.
 */

const ALIAS = 'operator';
const DEFAULT_AMOUNT = 1000n;
const DEFAULT_MAX_AGE_MIN = 5;
const HEALTH_CHECK_TIMEOUT_MS = 30_000;
const L1_L2_MESSAGE_TIMEOUT_SEC = 30 * 60;

interface DeploymentEntry {
  tag: string;
  portal: string;
  l2Token: string;
  token: string;
  nitroValidator: string;
}

async function main() {
  const env = parseEnvFlag(process.argv);
  const tag = parseStringFlag(process.argv, 'tag');
  if (!tag) {
    throw new Error('Missing required --tag flag (e.g. --tag dev-2026.05.19).');
  }

  if (env === 'dev') {
    console.log('--env dev: hydrating L1/L2 config from SSM + Secrets Manager...');
    await hydrateProcessEnvForDev();
  }

  // Resolve the bridge tuple. CLI flags win; --env-registry-url is the
  // local-dev convenience for "just look it up by --tag".
  const tuple = await resolveDeploymentTuple(tag);
  console.log(`Resolved deployment tuple for ${tag}:`);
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
      'Missing TEE enclave URL. Pass --tee-url http://<host-ip>:8080/rpc or export TEE_ENCLAVE_HTTP_URL.',
    );
  }
  process.env.TEE_ENCLAVE_HTTP_URL = teeUrl;
  const healthUrl = deriveHealthUrl(teeUrl);
  console.log(`Enclave RPC:    ${teeUrl}`);
  console.log(`Enclave health: ${healthUrl}`);

  // The L2 operator account is the same one `ensure_l2_account` pinned in SSM. Mirror it into
  // .accounts/ so setupContext's standard load path picks it up. Idempotent — overwrites a stale
  // local copy from a prior run with the same SSM-pinned address.
  if (env === 'dev') {
    await mirrorOperatorFromSsm();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Check 1: /health 200
  // ──────────────────────────────────────────────────────────────────────
  console.log('\n[1/3] proxy /health...');
  await fetchOk(healthUrl, HEALTH_CHECK_TIMEOUT_MS);
  console.log('  /health 200 OK');

  // ──────────────────────────────────────────────────────────────────────
  // Set up context (loads operator, registers L2 contract, builds L1 client + portal handle, and
  // connects the TEE signer — which itself validates the on-chain binding + PCR0 approval).
  // ──────────────────────────────────────────────────────────────────────
  const { node, wallet, paymentMethod, accounts, teeSigner, l1Client, portal, l2Token } = await setupContext({
    aliases: [ALIAS],
    tee: true,
    portal: true,
    l2Token: true,
  });
  const operator = accounts[ALIAS];
  const tokenAddr = tuple.token as `0x${string}`;
  const amount = DEFAULT_AMOUNT;

  // ──────────────────────────────────────────────────────────────────────
  // Check 2: deposit → claim → balance round-trip
  // ──────────────────────────────────────────────────────────────────────
  console.log(`\n[2/3] deposit → claim → balance (amount=${amount})...`);

  console.log(`  Minting ${amount} TST to ${l1Client.account.address}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'mint',
      args: [l1Client.account.address, amount],
    }),
  });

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
  const {
    receipt: depositReceipt,
    txHash: depositTxHash,
    sharedSecret,
    event: depositEvent,
  } = await l1Ops.deposit(portal, { recipient: operator.address, amount }, { waitForReceipt: true });
  console.log(`    deposit tx: ${depositTxHash} (block ${depositReceipt!.blockNumber})`);
  if (!depositEvent) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  const { leafIndex: messageLeafIndex, messageKey } = depositEvent;

  console.log('  Waiting for L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(node, messageKey, { timeoutSeconds: L1_L2_MESSAGE_TIMEOUT_SEC });

  console.log('  Claiming on L2 (sponsored fee, real proof)...');
  const claimBefore = await balanceOf(l2Token, operator.address);
  const { receipt: claimReceipt } = await l2Ops.submit({ wallet, node, paymentMethod }, operator.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [{ kind: 'claim', recipient: operator.address, amount, sharedSecret, messageLeafIndex, messageKey }],
  });
  console.log(`    claim tx: ${claimReceipt.txHash.toString()} (block ${claimReceipt.blockNumber})`);

  const claimAfter = await balanceOf(l2Token, operator.address);
  const delta = claimAfter - claimBefore;
  if (delta !== amount) {
    throw new Error(`Balance delta ${delta} ≠ deposited ${amount} (before=${claimBefore} after=${claimAfter}).`);
  }
  console.log(`  Balance OK: ${claimBefore} → ${claimAfter} (Δ${delta})`);

  // ──────────────────────────────────────────────────────────────────────
  // Check 3: attestation freshness
  // ──────────────────────────────────────────────────────────────────────
  const maxAgeMin = Number(parseStringFlag(process.argv, 'max-attestation-age-min') ?? DEFAULT_MAX_AGE_MIN);
  if (!Number.isFinite(maxAgeMin) || maxAgeMin <= 0) {
    throw new Error(`--max-attestation-age-min must be a positive number (got ${maxAgeMin}).`);
  }
  console.log(`\n[3/3] attestation freshness (≤ ${maxAgeMin}m)...`);
  const fresh = await RemoteTeeSigner.getAttestation(teeUrl);
  const { payloadBytes } = parseCoseSign1(fresh.attestation);
  const parsed = parseNitroPayload(payloadBytes);
  if (parsed.timestamp == null) {
    throw new Error('Attestation document has no timestamp field — refusing to attest freshness.');
  }
  const ageMs = Date.now() - Number(parsed.timestamp);
  const maxAgeMs = maxAgeMin * 60_000;
  console.log(
    `  Attestation timestamp: ${new Date(Number(parsed.timestamp)).toISOString()} (age ${(ageMs / 1000).toFixed(1)}s)`,
  );
  if (ageMs < 0) {
    throw new Error(`Attestation timestamp is in the future by ${(-ageMs / 1000).toFixed(1)}s — runner clock skew?`);
  }
  if (ageMs > maxAgeMs) {
    throw new Error(`Attestation is ${Math.floor(ageMs / 60_000)}m old (> ${maxAgeMin}m); enclave may be wedged.`);
  }

  console.log('\nAll checks passed.');
  console.log(
    `::oxide-smoke::${JSON.stringify({ tag, portal: tuple.portal, amount: amount.toString(), attestationAgeMs: ageMs })}`,
  );
}

async function balanceOf(
  l2Token: Awaited<ReturnType<typeof setupContext>>['l2Token'],
  owner: AztecAddress,
): Promise<bigint> {
  const { result } = await l2Token.methods.balance_of_private(owner).simulate({ from: owner });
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
    throw new Error(`Invalid --tee-url: ${rpcUrl}`);
  }
}

async function resolveDeploymentTuple(tag: string): Promise<DeploymentEntry> {
  const portal = parseStringFlag(process.argv, 'portal');
  const l2Token = parseStringFlag(process.argv, 'l2-token');
  const token = parseStringFlag(process.argv, 'token');
  const nitroValidator = parseStringFlag(process.argv, 'nitro-validator');
  if (portal && l2Token && token && nitroValidator) {
    return { tag, portal, l2Token, token, nitroValidator };
  }

  const envRegistryUrl = parseStringFlag(process.argv, 'env-registry-url');
  if (!envRegistryUrl) {
    throw new Error(
      'Missing deployment tuple. Pass --portal / --l2-token / --token / --nitro-validator, or --env-registry-url <url> to look up by --tag.',
    );
  }
  const res = await fetch(envRegistryUrl, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`env-registry fetch ${envRegistryUrl} returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    deployments?: Record<string, Partial<DeploymentEntry>>;
  };
  const entry = body.deployments?.[tag];
  if (!entry) {
    throw new Error(`env-registry has no entry for tag ${tag} (checked ${envRegistryUrl}).`);
  }
  for (const field of ['portal', 'l2Token', 'token', 'nitroValidator'] as const) {
    if (!entry[field]) {
      throw new Error(`env-registry entry for ${tag} missing required field '${field}'.`);
    }
  }
  return { tag, ...(entry as Omit<DeploymentEntry, 'tag'>) };
}

async function mirrorOperatorFromSsm(): Promise<void> {
  const [address, secret] = await Promise.all([readDevL2OperatorAddress(), readDevL2OperatorSecret()]);
  if (!address || !secret) {
    throw new Error(
      'SSM has no cached L2 operator account. Run `deploy:ensure-l2-account --env dev` first (cd-dev does this in register-enclave).',
    );
  }
  // Overwrite any stale local file — SSM is the source of truth for cd-dev.
  accountStore.save(
    ALIAS,
    Fr.fromHexString(secret.secret),
    Fr.fromHexString(secret.salt),
    AztecAddress.fromString(address),
  );
  console.log(`Mirrored SSM-cached ${ALIAS} → .accounts/${ALIAS}.json (${address}).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
