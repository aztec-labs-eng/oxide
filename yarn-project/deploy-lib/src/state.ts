import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import type { ClaimStore, FeeJuicePendingClaim } from './fee_juice.js';
import { type RuntimeInputs, parseRuntimeInputs, runtimeValue } from './runtime_inputs.js';

/**
 * The SSM-backed reader of one version's runtime state. The desired-state deploy records a version's values in
 * `versions/<v>/desired-runtime`, which Terraform writes; the ops scripts and the registrar read them here.
 *
 * Layout (the deployment env is one of `dev` / `staging` / `prod`):
 *   /oxide/<deployment-env>/l1/*            shared L1 handles (written by oxide-infra)
 *   /oxide/<deployment-env>/shared/*        shared infra handles
 *   /oxide/<deployment-env>/versions/<v>/*  this version's runtime inputs and outputs
 *
 * Secrets (Secrets Manager): the L1 RPC URL (embeds a provider API key) and the portal deployer key.
 */

export type DeploymentEnv = 'dev' | 'staging' | 'prod';

const DEFAULT_REGION = 'us-east-1';

/** The three refund Solidity verifier addresses (all compile to `HonkVerifier`). */
export interface RefundVerifiers {
  frozenNotes: string;
  frozenDeposit: string;
  unprocessedDeposit: string;
  /** Libraries forge linked into the verifiers at the broadcast, as `path:Name:0xaddress`, for explorer verification. */
  libraries?: string[];
}

/** The Aztec deployment the portal was bound to. */
export interface AztecDeployment {
  registry: string;
  rollupVersion: string;
}

/**
 * The per-version inputs a deploy cannot discover for itself. `feeJuiceBridgeAmount` sizes the L1→L2 fee-juice
 * bridge (optional; defaults apply); `rollupVersion` is the optional drift pin. Keyed by role so callers name an
 * input rather than re-typing its SSM suffix.
 */
export const SEED_INPUT_KEYS = {
  aztecNodeUrl: 'aztec-node-url',
  rollupVersion: 'rollup-version',
  feeJuiceBridgeAmount: 'fee-juice-bridge-amount',
} as const;

/** The L2 accounts a version provisions: `operator` sends the registration txs, `resolver` is the
 *  account resolver-service broadcasts new SIPA from. Each gets its own version-scoped SSM pair. */
export type L2AccountRole = 'operator' | 'resolver';

/**
 * Typed view of one version's deploy state. Construct with {@link VersionState.forDeploymentEnv} (real AWS
 * clients) or directly with injected clients for tests. Reads validate required values and throw a
 * pointed error rather than letting a downstream tool fail on an empty string.
 */
export class VersionState {
  readonly deploymentEnv: DeploymentEnv;
  readonly version: string;
  private readonly ssm: SSMClient;
  private readonly secrets: SecretsManagerClient;
  private desiredInputs?: Promise<RuntimeInputs | undefined>;

  constructor(version: string, ssm: SSMClient, secrets: SecretsManagerClient, deploymentEnv: DeploymentEnv = 'dev') {
    this.version = version;
    this.ssm = ssm;
    this.secrets = secrets;
    this.deploymentEnv = deploymentEnv;
  }

  /** Build a `VersionState` with real AWS clients in us-east-1 for the given deployment env (SSM/Secrets under
   * `/oxide/<deployment-env>/…` and `oxide/<deployment-env>/…`). An optional named AWS profile selects the
   * account. */
  static forDeploymentEnv(deploymentEnv: DeploymentEnv, version: string, profile?: string): VersionState {
    const credentials = cliCredentialProvider(profile);
    return new VersionState(
      version,
      new SSMClient({ region: DEFAULT_REGION, credentials }),
      new SecretsManagerClient({ region: DEFAULT_REGION, credentials }),
      deploymentEnv,
    );
  }

  // ── Parameter-name helpers ──────────────────────────────────────────────────

  private get prefix(): string {
    return `/oxide/${this.deploymentEnv}`;
  }
  /** /oxide/<deployment-env>/versions/<version> — the parent of every per-version param. The single authority
   * for the version-scoped path layout; consumers outside TS (the migration's stale-SSM reset) read
   * it through a helper rather than re-templating the path. */
  get versionPrefix(): string {
    return `${this.prefix}/versions/${this.version}`;
  }
  /** /oxide/<deployment-env>/versions/<version>/<key> */
  versionParam(key: string): string {
    return `${this.versionPrefix}/${key}`;
  }
  /** /oxide/<deployment-env>/l1/<key> */
  l1Param(key: string): string {
    return `${this.prefix}/l1/${key}`;
  }
  /** /oxide/<deployment-env>/shared/<key> */
  sharedParam(key: string): string {
    return `${this.prefix}/shared/${key}`;
  }
  private secretId(key: string): string {
    return `oxide/${this.deploymentEnv}/${key}`;
  }

  // ── SSM primitives ──────────────────────────────────────────────────────────

  private readDesiredInputs(): Promise<RuntimeInputs | undefined> {
    this.desiredInputs ??= this.getRawParameter(this.versionParam('desired-runtime')).then(raw =>
      raw === undefined ? undefined : parseRuntimeInputs(raw, this.deploymentEnv, this.version),
    );
    return this.desiredInputs;
  }

  private async getOptional(name: string): Promise<string | undefined> {
    const inputs = await this.readDesiredInputs();
    const desired = await runtimeValue(inputs, name, { ssm: this.ssm, secrets: this.secrets });
    return inputs && name.startsWith(`${this.versionPrefix}/`) ? desired : (desired ?? this.getRawParameter(name));
  }

  private async getRawParameter(name: string): Promise<string | undefined> {
    try {
      const res = await this.ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      return res.Parameter?.Value ?? undefined;
    } catch (err: unknown) {
      if (isParameterNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  private async getRequired(name: string): Promise<string> {
    const value = await this.getOptional(name);
    if (!value) {
      throw new Error(`SSM parameter ${name} is empty or missing`);
    }
    return value;
  }

  /** Read a required shared handle, pointing at the bootstrap step that writes it on a miss. */
  private async getRequiredShared(name: string): Promise<string> {
    const value = await this.getOptional(name);
    if (!value) {
      throw new Error(
        `missing shared handle ${name} — run the oxide-infra account bootstrap / shared L1 deploy first.`,
      );
    }
    return value;
  }

  private async put(name: string, value: string, secure = false, overwrite = true): Promise<void> {
    await this.ssm.send(
      new PutParameterCommand({
        Name: name,
        Value: value,
        Type: secure ? 'SecureString' : 'String',
        Overwrite: overwrite,
      }),
    );
  }

  /** Delete a version-scoped parameter. Tolerates an already-absent parameter (returns false). */
  async deleteVersionParam(key: string): Promise<boolean> {
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: this.versionParam(key) }));
      return true;
    } catch (err: unknown) {
      if (isParameterNotFound(err)) {
        return false;
      }
      throw err;
    }
  }

  // ── Shared L1 handles (read-only here) ──────────────────────────────────────

  chainId(): Promise<string> {
    return this.getRequiredShared(this.l1Param('chain-id'));
  }
  /** The bridge underlying. `token-address` is the canonical key; `test-token-address` is the
   *  legacy fallback deployment envs deployed before the rename still carry. */
  async token(): Promise<string> {
    const value =
      (await this.getOptional(this.l1Param('token-address'))) ??
      (await this.getOptional(this.l1Param('test-token-address')));
    if (!value) {
      throw new Error(
        `missing shared handle ${this.l1Param('token-address')} — run the shared L1 deploy (infra/scripts/shared-l1.sh) first.`,
      );
    }
    return value;
  }
  /** Optional read of a shared L1 handle by key. */
  optionalL1(key: string): Promise<string | undefined> {
    return this.getOptional(this.l1Param(key));
  }

  // ── Shared infra handles (read-only here) ───────────────────────────────────

  fleetCloudMapNamespaceName(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('fleet/cloudmap-namespace-name'));
  }

  // ── Version inputs ───────────────────────────────────────────────────────────

  aztecNodeUrl(): Promise<string> {
    return this.getRequired(this.versionParam(SEED_INPUT_KEYS.aztecNodeUrl));
  }
  /** The optional rollup-version drift pin. Empty string = no pin (track live). */
  async rollupVersionPin(): Promise<string> {
    return (await this.getOptional(this.versionParam(SEED_INPUT_KEYS.rollupVersion))) ?? '';
  }
  /** Optional fee-juice bridge amount (base units, decimal string). */
  getFeeJuiceBridgeAmount(): Promise<string | undefined> {
    return this.getOptional(this.versionParam(SEED_INPUT_KEYS.feeJuiceBridgeAmount));
  }

  // ── Fee-juice pending claim (crash-safe bridge → claim resume point) ──────────

  /** Role-scoped: a claim's L1→L2 message names its recipient, so one role's crashed bridge must
   *  never be resumed as another's. */
  private feeJuicePendingClaimKey(role: L2AccountRole): string {
    return role === 'operator' ? 'fee-juice-pending-claim' : `${role}-fee-juice-pending-claim`;
  }

  /** The role's fee-juice claim slot, held as a SecureString: the claim secret is spend authority
   *  over the bridged funds until claimed. */
  claimStore(role: L2AccountRole): ClaimStore {
    const key = this.feeJuicePendingClaimKey(role);
    const param = this.versionParam(key);
    return {
      location: param,
      get: async () => {
        const raw = await this.getOptional(param);
        if (!raw) {
          return undefined;
        }
        const parsed = JSON.parse(raw) as Partial<FeeJuicePendingClaim>;
        if (
          !parsed.claimAmount ||
          !parsed.claimSecret ||
          !parsed.messageHash ||
          parsed.messageLeafIndex === undefined
        ) {
          throw new Error(`SSM ${param} JSON is missing claim fields`);
        }
        return parsed as FeeJuicePendingClaim;
      },
      set: claim => this.put(param, JSON.stringify(claim), true),
      clear: async () => {
        await this.deleteVersionParam(key);
      },
    };
  }

  // ── Secrets ─────────────────────────────────────────────────────────────────

  async l1RpcUrl(): Promise<string> {
    const id = this.secretId('l1-rpc-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value) {
      throw new Error(`Secret ${id} has no SecretString. Seed via \`aws secretsmanager put-secret-value\`.`);
    }
    if (!/^https?:\/\//.test(value)) {
      throw new Error(`Secret ${id} is not an http(s) URL.`);
    }
    return value;
  }

  async deployerKey(): Promise<string> {
    const id = this.secretId('portal-deployer-key');
    const value = (await this.getSecret(id))?.trim();
    if (!value) {
      throw new Error(`Secret ${id} has no SecretString (binary secrets are not supported here)`);
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(
        `Secret ${id} is not a 32-byte 0x-prefixed hex private key. Re-seed via \`aws secretsmanager put-secret-value\`.`,
      );
    }
    return value;
  }

  /** The dedicated fleet-registrar EOA key. Gas-only authority: registration is permissionless. */
  async registrarKey(): Promise<string> {
    const id = this.secretId('tee-registrar-key');
    const value = (await this.getSecret(id))?.trim();
    if (!value) {
      throw new Error(`Secret ${id} has no SecretString. Seed via infra/scripts/seed-secrets.sh.`);
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 32-byte 0x-prefixed hex private key.`);
    }
    return value;
  }

  async aztecNodeApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.secretId('aztec-node-api-key')))?.trim() || undefined;
  }

  private async getSecret(id: string): Promise<string | undefined> {
    const desired = await runtimeValue(await this.readDesiredInputs(), id, { ssm: this.ssm, secrets: this.secrets });
    if (desired !== undefined) {
      return desired;
    }
    try {
      const res = await this.secrets.send(new GetSecretValueCommand({ SecretId: id }));
      return res.SecretString ?? undefined;
    } catch (err: unknown) {
      // An unprovisioned secret resolves to undefined, so optional reads (etherscan key) degrade
      // gracefully and required reads surface their own pointed "seed this" error rather than a raw
      // SDK throw. Mirrors getOptional's ParameterNotFound handling on the SSM side.
      if (isSecretNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  // ── Version outputs ─────────────────────────────────────────────────────────

  getPortal(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('portal'));
  }

  async getVerifiers(): Promise<RefundVerifiers | undefined> {
    const raw = await this.getOptional(this.versionParam('verifiers'));
    return raw ? (JSON.parse(raw) as RefundVerifiers) : undefined;
  }

  async getAztecDeployment(): Promise<AztecDeployment | undefined> {
    const raw = await this.getOptional(this.versionParam('aztec-deployment'));
    return raw ? (JSON.parse(raw) as AztecDeployment) : undefined;
  }

  getL2Token(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('l2-token'));
  }

  getPlainWithdrawalExecutor(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('plain-withdrawal-executor'));
  }
  /** The version's L2 Broadcaster (AztecAddress) — resolver-service enqueues L1 operations through it. */
  getL2Broadcaster(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('l2-broadcaster'));
  }

  getPcr0(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('pcr0'));
  }

  getEnclaveUrl(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('enclave-url'));
  }

  // ── L2 accounts (address + secret pair per role) ─────────────────────────────

  l2AccountParam(role: L2AccountRole): string {
    return this.versionParam(`l2-${role}-account`);
  }
  l2AccountSecretParam(role: L2AccountRole): string {
    return this.versionParam(`l2-${role}-account-secret`);
  }

  getL2AccountAddress(role: L2AccountRole): Promise<string | undefined> {
    return this.getOptional(this.l2AccountParam(role));
  }

  async getL2AccountSecret(role: L2AccountRole): Promise<{ secret: string; salt: string } | undefined> {
    const value = await this.getOptional(this.l2AccountSecretParam(role));
    if (!value) {
      return undefined;
    }
    const parsed = JSON.parse(value) as { secret?: string; salt?: string };
    if (!parsed.secret || !parsed.salt) {
      throw new Error(`SSM ${this.l2AccountSecretParam(role)} JSON missing secret/salt fields`);
    }
    return { secret: parsed.secret, salt: parsed.salt };
  }
}

export function isParameterNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ParameterNotFound';
}

export function isSecretNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ResourceNotFoundException';
}
