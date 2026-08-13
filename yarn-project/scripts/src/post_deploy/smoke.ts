import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { TxHash } from '@aztec/stdlib/tx';

import { hydrateProcessEnvFor, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { requireEnv } from '@oxide/deploy-lib/env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { TestERC20Abi } from '@oxide/l1-contracts';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';

import type { StepOpts } from '../deploy/cli_args.js';
import { runAsScript } from '../lib/entrypoint.js';
import { mirrorOperatorFromSsm } from '../lib/operator_alias.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';

/**
 * Post-deploy smoke for one version. Verifies the just-deployed portal end-to-end:
 *
 *   1. `GET /health` on the TEE proxy returns 200.
 *   2. Deposit on L1 to the version's operator account through the new portal, see it reflected in
 *      `balance_of` on L2, then spend it with a TEE-signed self-transfer. A successful transfer proves
 *      the live enclave holds the key the portal registered — i.e. the deployed enclave is the attested one.
 *
 * Invocation:
 *   --deployment-env dev --version v4 [--tee-url <url>]
 *       resolves the whole tuple + enclave URL from /oxide/<deployment-env>/versions/v4/* via hydrate;
 *       --tee-url overrides the enclave URL (e.g. to probe one host).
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
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error('Missing required --version flag (e.g. --version v4).');
  }

  console.log(`--deployment-env ${deploymentEnv}: hydrating version '${version}' from SSM + Secrets Manager...`);
  await hydrateProcessEnvFor(deploymentEnv, version);
  // hydrate exported the version outputs + shared handles into process.env.
  const tuple: DeploymentTuple = {
    portal: requireEnv('PORTAL_ADDRESS'),
    l2Token: requireEnv('L2_TOKEN_ADDRESS'),
    token: requireEnv('TOKEN_ADDRESS'),
    nitroValidator: requireEnv('NITRO_VALIDATOR_ADDRESS'),
  };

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
      'Missing TEE enclave URL. It comes from /oxide/<deployment-env>/versions/<version>/enclave-url; ' +
        'pass --tee-url http://<host-ip>:8080/rpc to override.',
    );
  }
  process.env.TEE_ENCLAVE_HTTP_URL = teeUrl;
  const healthUrl = deriveHealthUrl(teeUrl);
  console.log(`Enclave RPC:    ${teeUrl}`);
  console.log(`Enclave health: ${healthUrl}`);

  // The L2 operator account is the same one `ensure_l2_account` pinned in version SSM. Mirror it
  // into .accounts/ so setupContext's standard load path picks it up. Idempotent.
  const alias = await mirrorOperatorFromSsm(deploymentEnv, version);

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
  const profile = profileFor(deploymentEnv);
  const { node, wallet, accounts, teeSigner, l1Client, portal, l2Token } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
  });
  const operator = accounts[alias];
  const tokenAddr = tuple.token as `0x${string}`;
  // Size the send on top of the portal's FPC funding cut so DEFAULT_AMOUNT lands on L2 whatever the cut is.
  const amount = DEFAULT_AMOUNT + (await portal.getFpcFundingCut());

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
  // The event amount is the L2-credited amount: the sent amount minus the portal's FPC funding cut.
  const { leafIndex: messageLeafIndex, messageKey, amount: creditedAmount } = depositEvent;

  console.log('  Waiting for L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(node, messageKey, { timeoutSeconds: L1_L2_MESSAGE_TIMEOUT_SEC });

  console.log('  Storing the deposit hint in the PXE...');
  const balanceBefore = await balanceOf(l2Token, operator.address);
  await l2Token.methods
    .store_deposit(messageLeafIndex, creditedAmount, operator.address, sharedSecretSalt)
    .simulate({ from: operator.address });

  const balanceAfterStore = await balanceOf(l2Token, operator.address);
  const storeDelta = balanceAfterStore - balanceBefore;
  if (storeDelta !== creditedAmount) {
    throw new Error(
      `Stored-deposit balance delta ${storeDelta} ≠ credited ${creditedAmount} (before=${balanceBefore} after=${balanceAfterStore}).`,
    );
  }
  console.log(`  Stored deposit counts toward balance: ${balanceBefore} → ${balanceAfterStore} (Δ${storeDelta})`);

  console.log('  Transferring on L2 (real proof, spending deposit)...');
  const { receipt: transferReceipt } = await l2Ops.submit({ wallet, chain: node }, operator.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [{ kind: 'transfer', from: operator.address, to: operator.address, amount: creditedAmount }],
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(alias, TxHash.zero()),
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
    `Smoke passed for ${version}: deposit → store → transfer (deposit spend) round-trip against ${tuple.portal}.`,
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
  // The proxy listens on the same host:port for /rpc + /health.
  try {
    const u = new URL(rpcUrl);
    u.pathname = '/health';
    u.search = '';
    return u.toString();
  } catch {
    throw new Error(`Invalid tee-url: ${rpcUrl}`);
  }
}

runAsScript(import.meta.url, run);
