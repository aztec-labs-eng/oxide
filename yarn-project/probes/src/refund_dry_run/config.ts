import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { DepositRefundKind } from '@oxide/oxide-client/deposit_refund_eligibility.js';

export type SeededDepositKind = Extract<DepositRefundKind, 'frozen-deposit' | 'unprocessed-deposit'>;
export const SEEDED_DEPOSIT_KINDS: readonly SeededDepositKind[] = ['frozen-deposit', 'unprocessed-deposit'];

/** A deposit that the seeding script made for the probe account. */
export interface SeededDeposit {
  portal: string;
  kind: SeededDepositKind;
  amount: string;
  sharedSecretSalt: string;
  messageKey: string;
  messageLeafIndex: string;
  /** Set while the seeding script has not confirmed the deposit. The probe ignores such an entry. */
  pending?: boolean;
}

/** The probe account secret: `ops:seed-refund-probe` writes it, and ops store it in Secrets Manager. */
export interface ProbeAccount {
  secret: string;
  salt: string;
  l1Recipient: string;
  /** The L2 address that sends the probe its note. The probe PXE registers it to find that note. */
  sender?: string;
  deposits: SeededDeposit[];
}

export interface ManifestPortal {
  label: string;
  portal: string;
  l2Token: string;
  rollupVersion: string;
  enclaveUrl: string;
  plainWithdrawalExecutor: string;
}

export interface RefundDryRunConfig {
  manifestUrl: string;
  label: string;
  deployParameterPrefix: string;
  l1RpcUrl: string;
  aztecNodeApiKey?: string;
  account: ProbeAccount;
}

export function readConfig(env: NodeJS.ProcessEnv): RefundDryRunConfig {
  return {
    manifestUrl: required(env, 'OXIDE_DEPLOYMENT_ENV_MANIFEST_URL'),
    label: required(env, 'OXIDE_PROBE_REFUND_LABEL'),
    deployParameterPrefix: required(env, 'OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX'),
    l1RpcUrl: required(env, 'L1_RPC_URL'),
    aztecNodeApiKey: env.AZTEC_NODE_API_KEY?.trim() || undefined,
    account: parseProbeAccount(required(env, 'OXIDE_PROBE_REFUND_ACCOUNT')),
  };
}

export function parseProbeAccount(json: string): ProbeAccount {
  const account = JSON.parse(json) as ProbeAccount;
  Fr.fromHexString(account.secret);
  Fr.fromHexString(account.salt);
  EthAddress.fromString(account.l1Recipient);
  if (account.sender !== undefined) {
    AztecAddress.fromStringUnsafe(account.sender);
  }
  account.deposits ??= [];
  if (!Array.isArray(account.deposits)) {
    throw new Error('The probe account deposits are not an array');
  }
  for (const deposit of account.deposits) {
    if (!SEEDED_DEPOSIT_KINDS.includes(deposit.kind)) {
      throw new Error(`Unknown deposit kind ${deposit.kind}`);
    }
  }
  return account;
}

/** The confirmed seeded deposit of `kind` on `portal`, if there is one. */
export function findDeposit(account: ProbeAccount, portal: string, kind: SeededDepositKind): SeededDeposit | undefined {
  return account.deposits.find(d => !d.pending && d.portal.toLowerCase() === portal.toLowerCase() && d.kind === kind);
}

/** The bridges of the deployment with `label` in a schema 5 deployment env manifest. */
export function manifestPortals(manifest: unknown, label: string): ManifestPortal[] {
  const { deployments } = manifest as { deployments?: Array<Record<string, unknown> & { bridges?: unknown[] }> };
  const deployment = deployments?.find(entry => entry.label === label);
  if (!deployment || !Array.isArray(deployment.bridges) || deployment.bridges.length === 0) {
    throw new Error(`The manifest has no bridges for label ${label}`);
  }
  const { bridges, ...shared } = deployment;
  return bridges.map(bridge => {
    const entry = { ...shared, ...(bridge as Record<string, unknown>) };
    const field = (key: keyof ManifestPortal) => {
      if (typeof entry[key] !== 'string') {
        throw new Error(`Manifest label ${label} has no ${key}`);
      }
      return entry[key];
    };
    return {
      label,
      portal: field('portal'),
      l2Token: field('l2Token'),
      rollupVersion: field('rollupVersion'),
      enclaveUrl: field('enclaveUrl'),
      plainWithdrawalExecutor: field('plainWithdrawalExecutor'),
    };
  });
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}
