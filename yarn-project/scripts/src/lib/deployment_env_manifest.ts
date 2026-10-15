import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `<deployment-env>.v4.json` document: `{ schemaVersion: "4", deployments: [Deployment…] }`, one self-contained
 * entry per portal. Entries are frozen facts: a republish can change provenance, the fleet fields, the endpoints and
 * the relayer identity, never a chain handle; a new deployment appends one entry and changes no other entry;
 * membership means supported. The deployer's manifest publisher is the only writer
 * (`deployer/src/composer/publish_deployment_manifest.ts`).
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
  /** The L1 underlying of this entry's portal. */
  token: string;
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
  /** The TeeRegistry and the PortalFactory of the bridge factory that deployed the Portal. Absent on entries
   *  published before the bridge factory. */
  teeRegistry?: string;
  portalFactory?: string;
  /** The rollup version's blessed intent implementations. Absent on entries published before the implementations
   *  became version-scoped. */
  depositSIPAImplementation?: string;
  registrationSIPAImplementation?: string;
  updateMetadataSIPAImplementation?: string;
  relayerAddress?: string;
  swapEscrowFactory?: string;
  swapEscrowFactoryV2?: string;
  cctpBridgeEscrowFactory?: string;
  acrossBridgeEscrowFactory?: string;
  registrationController?: string;
};

export interface DeploymentEnvManifest {
  schemaVersion: '4';
  deployments: Deployment[];
}

export function emptyManifest(): DeploymentEnvManifest {
  return { schemaVersion: '4', deployments: [] };
}

/** The fields a republish of a known portal may change. The writer owns `deployedAt` and `updatedAt`; every other
 *  field of the stored entry is frozen. `swapEscrowFactoryV2`, `cctpBridgeEscrowFactory` and
 *  `acrossBridgeEscrowFactory` are standalone contracts that no other contract of the entry binds: the wallet records the factory on each withdrawal it opens, so a moved factory serves new withdrawals
 *  and leaves the open ones on the factory they were opened with. The wallet computes the escrow address from the
 *  factory's `Args` layout, so a factory may move only to a factory with the same layout. A new layout needs a new
 *  key: `swapEscrowFactory` names the factory before `daiForGas` and is frozen, because older wallets still read it. */
const MUTABLE_FIELDS: ReadonlySet<string> = new Set([
  'gitSha',
  'enclaveUrl',
  'pcr0',
  'resolverGatewayUrl',
  'accountServiceUrl',
  'relayerAddress',
  'firstProverProofSubmitter',
  'swapEscrowFactoryV2',
  'cctpBridgeEscrowFactory',
  'acrossBridgeEscrowFactory',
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

function normalize(value: unknown): unknown {
  return typeof value === 'string' && value.startsWith('0x') ? value.toLowerCase() : value;
}

function isUnset(value: unknown): boolean {
  return value === '' || normalize(value) === ZERO_ADDRESS;
}

export function samePortal(a: string, b: string): boolean {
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
  const labelTokens = new Map<string, string>();
  const labelRollups = new Map<string, string>();
  for (const d of doc.deployments) {
    const portal = d.portal.toLowerCase();
    if (portals.has(portal)) {
      throw new Error(`portal ${d.portal} is listed twice`);
    }
    portals.add(portal);
    const key = labelToken(d);
    const other = labelTokens.get(key);
    if (other) {
      throw new Error(`label ${d.label} names two portals for token ${d.token}: ${other} and ${d.portal}`);
    }
    labelTokens.set(key, d.portal);
    const rollupVersion = labelRollups.get(d.label);
    if (rollupVersion !== undefined && rollupVersion !== d.rollupVersion) {
      throw new Error(`label ${d.label} names two rollup versions: ${rollupVersion} and ${d.rollupVersion}`);
    }
    labelRollups.set(d.label, d.rollupVersion);
  }
}

/** The label and the token as one string, to find two entries of one label for one token. */
function labelToken(d: Deployment): string {
  return `${d.label}/${d.token.toLowerCase()}`;
}

export function upsertDeployment(doc: DeploymentEnvManifest, entry: Deployment, now: string): DeploymentEnvManifest {
  const index = doc.deployments.findIndex(d => samePortal(d.portal, entry.portal));
  if (index === -1) {
    const clash = doc.deployments.find(d => labelToken(d) === labelToken(entry));
    if (clash) {
      throw new Error(
        `label ${entry.label} already names portal ${clash.portal} for token ${entry.token}; a new portal needs a new label`,
      );
    }
    return { ...doc, deployments: [...doc.deployments, { ...entry, deployedAt: now, updatedAt: now }] };
  }
  const stored = doc.deployments[index];
  const retired: Record<string, unknown> = {};
  for (const key of Object.keys(stored) as (keyof Deployment)[]) {
    if (key === 'deployedAt' || key === 'updatedAt' || MUTABLE_FIELDS.has(key)) {
      continue;
    }
    if (RETIRED_FIELDS.has(key)) {
      retired[key] = stored[key];
      continue;
    }
    if (LATE_FIELDS.has(key) && isUnset(stored[key])) {
      continue;
    }
    if (normalize(stored[key]) !== normalize(entry[key])) {
      throw new Error(`${key} changed for portal ${stored.portal}; deploy under a new label`);
    }
  }
  const replaced = { ...entry, ...retired, deployedAt: stored.deployedAt, updatedAt: now };
  return { ...doc, deployments: doc.deployments.map((d, i) => (i === index ? replaced : d)) };
}
