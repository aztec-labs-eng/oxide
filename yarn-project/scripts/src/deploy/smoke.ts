import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { TxHash } from '@aztec-labs/stdlib/tx';

import {
  type DeploymentEnv,
  hydrateProcessEnvFor,
  readDevL2AccountAddress,
  readDevL2AccountSecret,
} from '@oxide/deploy-lib/deployment_env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { TestERC20Abi } from '@oxide/l1-contracts';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import type { SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';

import { parseArgs } from 'node:util';

import { byLabel, readPublishedManifest } from '../lib/live_deployment.js';

const DEFAULT_AMOUNT = 1000n;
const HEALTH_CHECK_TIMEOUT_MS = 30_000;
const L1_L2_MESSAGE_TIMEOUT_SEC = 30 * 60;

/**
 * `deploy/deploy smoke --env <env> --label <label> [--tee-url <url>]`. Checks one label end to end, against the
 * contracts and the enclave URL of its published manifest entry:
 *
 *   1. `GET /health` on the TEE proxy returns 200.
 *   2. A deposit on L1 to the label's L2 operator account shows in `balance_of` on L2, and a TEE-signed self-transfer
 *      spends it. The transfer succeeds only if the live enclave holds the key the portal registered, so it proves
 *      that the deployed enclave is the attested one.
 *
 * The L1 RPC, the Aztec node, the deployer key and the operator account come from the label's SSM state. On dev and
 * staging the command mints the deposit on the test token. On prod the deployer must hold it. The command sends L1
 * and L2 transactions and can wait 30 minutes for the L1 to L2 message, so it runs by hand after a deploy, not in the
 * apply. AWS credentials resolve through the standard chain (`AWS_PROFILE`).
 */
export async function smokeCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: { env: { type: 'string' }, label: { type: 'string' }, 'tee-url': { type: 'string' } },
  });
  if (!values.env || !values.label) {
    throw new Error('Usage: deploy/deploy smoke --env <env> --label <label> [--tee-url <url>]');
  }
  const label = values.label;
  const { spec, doc } = await readPublishedManifest(values.env);
  const entry = byLabel(doc, label);
  const env = spec.environment;

  console.log(`--env ${env}: reading the runtime values of label '${label}' from SSM...`);
  await hydrateProcessEnvFor(env, label);
  // The published entry is what wallets read, so the checks use its contracts and its enclave.
  console.log(`Manifest entry for ${label}:`);
  console.log(`  portal:         ${entry.portal}`);
  console.log(`  l2Token:        ${entry.l2Token}`);
  console.log(`  token:          ${entry.token}`);
  console.log(`  nitroValidator: ${entry.nitroValidator}`);
  process.env.PORTAL_ADDRESS = entry.portal;
  process.env.L2_TOKEN_ADDRESS = entry.l2Token;
  process.env.TOKEN_ADDRESS = entry.token;
  process.env.NITRO_VALIDATOR_ADDRESS = entry.nitroValidator;

  const teeUrl = values['tee-url'] ?? entry.enclaveUrl;
  if (!teeUrl) {
    throw new Error(`The manifest entry for ${label} has no enclave URL. Pass --tee-url http://<host-ip>:8080/rpc.`);
  }
  process.env.TEE_ENCLAVE_HTTP_URL = teeUrl;
  const healthUrl = deriveHealthUrl(teeUrl);
  console.log(`Enclave RPC:    ${teeUrl}`);
  console.log(`Enclave health: ${healthUrl}`);

  const operatorState = await readOperator(env, label);

  // ──────────────────────────────────────────────────────────────────────
  // Check 1: /health 200
  // ──────────────────────────────────────────────────────────────────────
  console.log('\n[1/2] proxy /health...');
  await fetchOk(healthUrl, HEALTH_CHECK_TIMEOUT_MS);
  console.log('  /health 200 OK');

  // ──────────────────────────────────────────────────────────────────────
  // Set up context (registers L2 contract, builds L1 client + portal handle, and connects the TEE
  // signer — which itself validates its keys against the portal's `TeeRegistry`), then load the operator.
  // ──────────────────────────────────────────────────────────────────────
  const { node, wallet, teeSigner, l1Client, portal, l2Token } = await setupContext({
    tee: true,
    portal: true,
    l2Token: true,
  });
  const operator = await wallet.createSchnorrAccount(
    operatorState.secret,
    operatorState.salt,
    deriveSchnorrSigningKey(operatorState.secret),
  );
  if (!operator.address.equals(operatorState.address)) {
    throw new Error(
      `The operator secret of ${label} derives ${operator.address.toString()}, but the deploy recorded ` +
        `${operatorState.address.toString()}.`,
    );
  }
  const tokenAddr = entry.token as `0x${string}`;
  // Size the send on top of the portal's FPC funding cut so DEFAULT_AMOUNT lands on L2 whatever the cut is.
  const amount = DEFAULT_AMOUNT + (await portal.getFpcFundingCut());

  // ──────────────────────────────────────────────────────────────────────
  // Check 2: deposit → transfer → balance
  // ──────────────────────────────────────────────────────────────────────
  console.log(`\n[2/2] deposit → transfer → balance (amount=${amount})...`);

  if (env !== 'prod') {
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
    // The prod token (DAI) is not mintable, so the deployer is funded out of band.
    const held = (await l1Client.readContract({
      address: tokenAddr,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [l1Client.account.address],
    })) as bigint;
    if (held < amount) {
      throw new Error(
        `deployer ${l1Client.account.address} holds ${held} of the token ${tokenAddr} but the smoke deposit needs ` +
          `${amount}. Fund it out of band and run the smoke again.`,
      );
    }
    console.log(`  Token balance OK: ${held} (need ${amount}).`);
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
    resolveDepositSpendMetadata: () => operatorSpendMetadata(operatorState, TxHash.zero()),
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
    `Smoke passed for ${label}: deposit → store → transfer (deposit spend) round-trip against ${entry.portal}.`,
  );
}

/** The label's L2 operator from its SSM state: the address the deploy recorded, and its secret and salt. */
async function readOperator(
  env: DeploymentEnv,
  label: string,
): Promise<{ address: AztecAddress; secret: Fr; salt: Fr }> {
  const [address, secret] = await Promise.all([
    readDevL2AccountAddress(env, label, 'operator'),
    readDevL2AccountSecret(env, label, 'operator'),
  ]);
  if (!address || !secret) {
    throw new Error(`SSM has no L2 operator account for ${label}. Deploy the label first.`);
  }
  return {
    address: AztecAddress.fromStringUnsafe(address),
    secret: Fr.fromHexString(secret.secret),
    salt: Fr.fromHexString(secret.salt),
  };
}

/** Spend metadata of a note that the label's operator holds. The deploy creates the operator as a Schnorr account. */
export function operatorSpendMetadata(
  operator: { secret: Fr; salt: Fr },
  creationTxHash: TxHash,
): Promise<SpendMetadata> {
  return buildSpendMetadata({
    secret: operator.secret,
    salt: operator.salt,
    signingKey: deriveSchnorrSigningKey(operator.secret),
    creationTxHash,
  });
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
