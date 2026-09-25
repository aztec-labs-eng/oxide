import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `<deployment-env>.v4.json` document: `{ schemaVersion: "4", deployments: [Deployment…] }`, one self-contained
 * entry per portal. Entries are frozen facts: a republish can change provenance, the fleet fields, the endpoints and
 * the relayer identity, never a chain handle; a new deployment appends one entry and changes no other entry;
 * membership means supported. The desired-state deploy is the only writer (`deploy/desired/manifest.ts`).
 */

type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** The env-level handles every entry carries. */
export interface SharedConfig {
  chainId: string;
  nameRegistry: string;
  accountMetadataRegistry: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  entryPoint: string;
  /** Permanent CREATE2 deployer every SIPA address commits to, and the add-only register of blessed intent
   *  implementations each version's deploy adds its pair to. */
  sipaFactory: string;
  sipaRecoveryProtocol?: 'legacy-eoa' | 'account';
  environmentGeneration?: string;
  sipaResolver: string;
  namePortal: string;
  zkTranscriptLib: string;
  token: string;
  certManager: string;
  nitroValidator: string;
  ensDomain: string;
  ensNode: string;
  resolverGatewayUrl: string;
  accountServiceUrl: string;
}

export type Deployment = SharedConfig & {
  withdrawalProtocol?: 'legacy' | 'l1-operation';
  portal: string;
  label: string;
  deployedAt: string;
  updatedAt: string;
  gitSha: string;
  rollupVersion: string;
  l2Token: string;
  l2Broadcaster: string;
  enclaveUrl: string;
  pcr0: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  depositSubsidy: string;
  withdrawalSubsidy: string;
  proverSubsidy: string;
  plainWithdrawalExecutor: string;
  operationExecutor: string;
  fpcFunder: string;
  fpcBeneficiary: string;
  fpcBeneficiarySalt: string;
  firstProverProofSubmitter?: string;
  /** The rollup version's blessed intent implementations. Absent on entries published before the implementations
   *  became version-scoped. */
  depositSIPAImplementation?: string;
  registrationSIPAImplementation?: string;
  updateMetadataSIPAImplementation?: string;
  relayerAddress?: string;
  swapEscrowFactory?: string;
  registrationController?: string;
  /** The per-transaction amount cap (`TX_AMOUNT_CAP`) compiled into `portal`, as a decimal string in raw token units.
   *  The desired-state deploy sets it only when it proves that the portal was created from its own compiled
   *  OxidePortal code and that this code contains the value. Absent means unknown. */
  txAmountCap?: string;
};

export interface DeploymentEnvManifest {
  schemaVersion: '4';
  deployments: Deployment[];
}

export function emptyManifest(): DeploymentEnvManifest {
  return { schemaVersion: '4', deployments: [] };
}

/** The fields a republish of a known portal may change. The writer owns `deployedAt` and `updatedAt`; every other
 *  field of the stored entry is frozen. `swapEscrowFactory` is a standalone contract that no other contract of the
 *  entry binds: the wallet records the factory on each withdrawal it opens, so a moved factory serves new withdrawals
 *  and leaves the open ones on the factory they were opened with. */
const MUTABLE_FIELDS: ReadonlySet<string> = new Set([
  'gitSha',
  'enclaveUrl',
  'pcr0',
  'resolverGatewayUrl',
  'accountServiceUrl',
  'relayerAddress',
  'firstProverProofSubmitter',
  'swapEscrowFactory',
]);

/** The fields the env provisions after the first publish: a stored zero address or empty string may take a real
 *  value once, and is frozen from then on. */
const LATE_FIELDS: ReadonlySet<string> = new Set(['namePortal', 'zkTranscriptLib', 'ensDomain', 'ensNode']);

/** The fields the writer no longer produces. A stored entry carries its value through a republish untouched — it is
 *  frozen, not mutable — and a new entry never gains one. `pool` and its successor `depositGateway` both named the
 *  contract deposits routed through before a SIPA settled straight into the Portal. `withdrawalSubsidyManager` paid
 *  the withdrawal, refund and prover subsidies before they split into `withdrawalSubsidy` and `proverSubsidy`.
 *  `l2SipaBroadcaster` named the L2 `Broadcaster` before its rename from `SIPABroadcaster`, and `depositSubsidyManager`
 *  named the `DepositSubsidy` before its rename from `DepositSubsidyManager`. */
const RETIRED_FIELDS: ReadonlySet<string> = new Set([
  'depositFeeStore',
  'pool',
  'depositGateway',
  'withdrawalSubsidyManager',
  'l2SipaBroadcaster',
  'depositSubsidyManager',
]);

/** The fields a writer sets only when it can prove the value. A writer that cannot prove it omits the field: a stored
 *  value carries through that republish, and an entry without one stays without one. A republish that proves another
 *  value fails. An entry published without the field gains it on the first publish that proves it. */
const PROVEN_FIELDS: ReadonlySet<string> = new Set(['txAmountCap']);

function normalize(value: unknown): unknown {
  return typeof value === 'string' && value.startsWith('0x') ? value.toLowerCase() : value;
}

function isUnset(value: unknown): boolean {
  return value === '' || normalize(value) === ZERO_ADDRESS;
}

function samePortal(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

const SCHEMA_PATH = '../generated/deployment-env-manifest.schema.json';

interface SchemaDocument {
  properties: { deployments: { items: unknown } };
}

function loadSchema(): SchemaDocument {
  const base = path.dirname(fileURLToPath(import.meta.url));
  return JSON.parse(readFileSync(path.resolve(base, SCHEMA_PATH), 'utf8')) as SchemaDocument;
}

function newAjv(): { compile: (schema: unknown) => ValidateFunction } {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n');
}

export function loadValidator(): ValidateFunction {
  return newAjv().compile(loadSchema());
}

export function validateManifest(doc: DeploymentEnvManifest): void {
  const validate = loadValidator();
  if (!validate(doc)) {
    throw new Error(`manifest fails schema validation:\n${formatErrors(validate)}`);
  }
  const portals = new Set<string>();
  const labels = new Map<string, string>();
  for (const d of doc.deployments) {
    const portal = d.portal.toLowerCase();
    if (portals.has(portal)) {
      throw new Error(`portal ${d.portal} is listed twice`);
    }
    portals.add(portal);
    const other = labels.get(d.label);
    if (other && !samePortal(other, d.portal)) {
      throw new Error(`label ${d.label} names two portals: ${other} and ${d.portal}`);
    }
    labels.set(d.label, d.portal);
  }
}

export function upsertDeployment(doc: DeploymentEnvManifest, entry: Deployment, now: string): DeploymentEnvManifest {
  const index = doc.deployments.findIndex(d => samePortal(d.portal, entry.portal));
  if (index === -1) {
    const clash = doc.deployments.find(d => d.label === entry.label);
    if (clash) {
      throw new Error(`label ${entry.label} already names portal ${clash.portal}; a new portal needs a new label`);
    }
    return { ...doc, deployments: [...doc.deployments, { ...entry, deployedAt: now, updatedAt: now }] };
  }
  const stored = doc.deployments[index];
  const carried: Record<string, unknown> = {};
  for (const key of Object.keys(stored) as (keyof Deployment)[]) {
    if (key === 'deployedAt' || key === 'updatedAt' || MUTABLE_FIELDS.has(key)) {
      continue;
    }
    if (RETIRED_FIELDS.has(key) || (PROVEN_FIELDS.has(key) && entry[key] === undefined)) {
      carried[key] = stored[key];
      continue;
    }
    if (LATE_FIELDS.has(key) && isUnset(stored[key])) {
      continue;
    }
    if (normalize(stored[key]) !== normalize(entry[key])) {
      throw new Error(`${key} changed for portal ${stored.portal}; deploy under a new label`);
    }
  }
  const replaced = { ...entry, ...carried, deployedAt: stored.deployedAt, updatedAt: now };
  return { ...doc, deployments: doc.deployments.map((d, i) => (i === index ? replaced : d)) };
}
