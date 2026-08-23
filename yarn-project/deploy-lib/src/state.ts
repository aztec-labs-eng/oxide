import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import type { ClaimStore, FeeJuicePendingClaim } from './fee_juice.js';
import { resolverLayerConfigFor } from './resolver_layer_config.js';

/**
 * The single SSM-backed state repository for the per-version deploy. Every parameter name, read, and
 * write goes through here, so a laptop run and a CI run touch byte-identical state and the deploy's
 * idempotency model lives in one typed place.
 *
 * Layout (the env is one of `dev` / `staging` / `prod`):
 *   /oxide/<env>/l1/*            shared L1 handles, read-only here (written by oxide-infra)
 *   /oxide/<env>/shared/*        shared protocol infra handles, read-only here
 *   /oxide/<env>/resolver/*           the resolver's own handles; the deploy reads exactly one of them
 *   /oxide/<env>/relayer/*       the relayer's own handles, this version's signer among them
 *   /oxide/<env>/versions/<v>/*  this version's seed inputs (read) + deploy outputs (read/write)
 *
 * Secrets (Secrets Manager): the L1 RPC URL (embeds a provider API key) and the portal deployer key.
 */

export type Env = 'dev' | 'staging' | 'prod';

const DEFAULT_REGION = 'us-east-1';

/** Per-version deploy outputs that downstream steps consume. Each is optional until its step runs. */
export interface VersionOutputs {
  portal?: string;
  verifiers?: RefundVerifiers;
  aztecDeployment?: AztecDeployment;
  l2Token?: string;
  pcr0?: string;
  enclaveUrl?: string;
}

/** The three refund Solidity verifier addresses (all compile to `HonkVerifier`). */
export interface RefundVerifiers {
  frozenNotes: string;
  frozenDeposit: string;
  unprocessedDeposit: string;
}

/** The Aztec deployment the portal was bound to, cached so later steps don't re-resolve and drift. */
export interface AztecDeployment {
  registry: string;
  rollupVersion: string;
}

/** Shared tee-fleet substrate handles, written once by the account bootstrap. */
export interface FleetShared {
  eifBucket: string;
  ecsCluster: string;
  namespaceId: string;
  namespaceName: string;
  albSecurityGroupId: string;
  routerSecurityGroupId: string;
  routerTaskRoleArn: string;
  routerExecutionRoleArn: string;
  registrarRoleArn: string;
  registrarSecurityGroupId: string;
  /** Fleet hosts' security group: ingress only from the router and the registrar. */
  hostSecurityGroupId: string;
  /** Baked TEE host AMI (Image Builder): the whole host toolchain, so a booting host installs nothing. */
  teeHostAmiId: string;
  /** SNS topic the per-version fleet alarms publish to. */
  alarmsTopicArn: string;
  /** Regional WAF Web ACL associated with each version's ALB (managed geo-block). */
  webAclArn: string;
  /** Public subnets: the ALB and the router tasks. */
  subnetIds: string[];
  /** Private subnets (no public IPs, NAT egress): the fleet hosts and the registrar Lambda. */
  privateSubnetIds: string[];
  /** Full OTLP/HTTP metrics URL of the env's private OTel collector; injected into producer task
   *  definitions verbatim as OTEL_EXPORTER_OTLP_METRICS_ENDPOINT. */
  otelCollectorEndpoint: string;
}

/** Per-version fleet handles, written by enclave-fleet and deleted by teardown. */
export interface FleetOutputs {
  asgName: string;
  launchTemplateId: string;
  albArn: string;
  albDns: string;
  targetGroupArn: string;
  cloudMapServiceId: string;
  routerServiceName: string;
  registrarLambdaName: string;
  eventRuleName: string;
  eifS3Key: string;
  eifSha256: string;
  tag: string;
}

/**
 * Version output keys grouped by what a teardown clears. Fleet-derived outputs + the L2 accounts are
 * cleared on a standard teardown (so the next deploy re-creates the fleet and provisions fresh
 * accounts); the L1/L2 outputs are host-independent and only cleared by a `--complete` teardown.
 */
export const HOST_OUTPUT_KEYS = ['enclave-url', 'pcr0', 'fleet'] as const;
export const L2_ACCOUNT_KEYS = [
  'l2-operator-account',
  'l2-operator-account-secret',
  'l2-resolver-account',
  'l2-resolver-account-secret',
] as const;
export const L1_L2_OUTPUT_KEYS = [
  'portal',
  'fpc-beneficiary',
  'pool',
  'deposit-subsidy-manager',
  'withdrawal-subsidy-manager',
  'operation-executor',
  'first-prover-proof-submitter',
  'fpc-funder',
  'verifiers',
  'aztec-deployment',
  'l2-token',
] as const;

/**
 * The one-time per-version seed inputs `seed` writes before a version's first deploy — the values a
 * deploy can't discover for itself. `feeJuiceBridgeAmount` sizes the L1→L2 fee-juice bridge (optional;
 * defaults apply); `rollupVersion` is the optional drift pin. `relayerKey` is the version's L1 relayer
 * signer, seeded by the resolver unit rather than the protocol seed (funded by hand; its
 * derived `relayerAddress` is published in the env manifest). Keyed by role so callers name an input
 * rather than re-typing its SSM suffix.
 */
export const SEED_INPUT_KEYS = {
  rollupVersion: 'rollup-version',
  relayerKey: 'relayer-key',
  relayerAddress: 'relayer-address',
  feeJuiceBridgeAmount: 'fee-juice-bridge-amount',
} as const;

/** Version-scoped record of the env-level FPC beneficiary this version's FPCFunder baked. An output of
 *  `portal-contracts`, not an input: the value is derived once per env and every version reads it. */
export const FPC_BENEFICIARY_KEY = 'fpc-beneficiary';

/** The L2 accounts a version provisions: `operator` sends the registration txs, `resolver` is the
 *  account resolver-service broadcasts SIPA notes from. Each gets its own version-scoped SSM pair. */
export type VersionL2AccountRole = 'operator' | 'resolver';

/** The environment's own L2 account: the broadcaster deploys with no version to pay from. It lives in the
 *  resolver's store, so a version store must not be able to name it. */
export type ResolverL2AccountRole = 'broadcaster';

export type L2AccountRole = VersionL2AccountRole | ResolverL2AccountRole;

/**
 * What `ensure_l2_account` needs of a state scope. `VersionState` and `ResolverState` both satisfy it at their
 * own role type, so the same provisioning path serves a version's operator account and the resolver's
 * env-scoped one without either being able to name the other's.
 */
export interface L2AccountStore<R extends L2AccountRole = L2AccountRole> {
  l2AccountParam(role: R): string;
  getL2AccountAddress(role: R): Promise<string | undefined>;
  getL2AccountSecret(role: R): Promise<{ secret: string; salt: string } | undefined>;
  writeL2Account(role: R, account: CachedL2Account): Promise<void>;
  repinL2AccountAddress(role: R, address: string): Promise<void>;
  claimStore(role: R): ClaimStore;
  getFeeJuiceBridgeAmount(): Promise<string | undefined>;
}

/** A version's L2 account keypair, pinned so every run of that version reuses one account per role. */
export interface CachedL2Account {
  address: string;
  /** Hex-encoded Fr. */
  secret: string;
  /** Hex-encoded Fr. */
  salt: string;
}

/** The per-version deployment tuple the env-manifest step publishes. Env-wide handles (token,
 *  certManager, nitroValidator, chain id) are published once in the manifest's `shared` block. */
export interface VersionDeployment {
  portal: string;
  pool: string;
  depositSubsidyManager: string;
  withdrawalSubsidyManager: string;
  l2Token: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  pcr0: string;
  enclaveUrl: string;
  rollupVersion: string;
  /** L1 EOA this version's relayer signs with; published so operators can fund it. Absent until the
   *  resolver unit seeds one, and permanently absent on envs that run none. */
  relayerAddress?: string;
  /** The version's OperationExecutor; relayers default their l1-operations mode to it. Absent on
   *  versions that predate it. */
  operationExecutor?: string;
  /** The version's FirstProverProofSubmitter; prover nodes target it so a proof captures first-prover
   *  status in the Pool. Absent on versions that predate it. */
  firstProverProofSubmitter?: string;
  /** The version's FPCFunder; receives the portal's FPC funding cut. Absent on versions that predate it. */
  fpcFunder?: string;
  /** bytes32 L2 address the version's FPCFunder deposits fee juice to. Absent on versions that predate it. */
  fpcBeneficiary?: string;
}

/**
 * Typed view of one version's deploy state. Construct with {@link VersionState.forDev} (real AWS
 * clients) or directly with injected clients for tests. Reads validate required values and throw a
 * pointed error rather than letting a downstream tool fail on an empty string.
 */
export class VersionState {
  readonly env: Env;
  readonly version: string;
  private readonly ssm: SSMClient;
  private readonly secrets: SecretsManagerClient;

  constructor(version: string, ssm: SSMClient, secrets: SecretsManagerClient, env: Env = 'dev') {
    this.version = version;
    this.ssm = ssm;
    this.secrets = secrets;
    this.env = env;
  }

  /** Build a `VersionState` with real AWS clients in us-east-1 for the given env (SSM/Secrets under
   * `/oxide/<env>/…` and `oxide/<env>/…`). An optional named AWS profile reads the
   * env from another account (the import subcommand's cross-account source). */
  static forEnv(env: Env, version: string, profile?: string): VersionState {
    const credentials = cliCredentialProvider(profile);
    return new VersionState(
      version,
      new SSMClient({ region: DEFAULT_REGION, credentials }),
      new SecretsManagerClient({ region: DEFAULT_REGION, credentials }),
      env,
    );
  }

  /** Build a `VersionState` with real `dev` AWS clients in us-east-1. */
  static forDev(version: string): VersionState {
    return VersionState.forEnv('dev', version);
  }

  // ── Parameter-name helpers ──────────────────────────────────────────────────

  private get prefix(): string {
    return `/oxide/${this.env}`;
  }
  /** /oxide/<env>/versions/<version> — the parent of every per-version param. The single authority
   * for the version-scoped path layout; consumers outside TS (the migration's stale-SSM reset) read
   * it through a helper rather than re-templating the path. */
  get versionPrefix(): string {
    return `${this.prefix}/versions/${this.version}`;
  }
  /** /oxide/<env>/versions/<version>/<key> */
  versionParam(key: string): string {
    return `${this.versionPrefix}/${key}`;
  }
  /** /oxide/<env>/l1/<key> */
  l1Param(key: string): string {
    return `${this.prefix}/l1/${key}`;
  }
  /** /oxide/<env>/shared/<key> */
  sharedParam(key: string): string {
    return `${this.prefix}/shared/${key}`;
  }
  /** A handle the resolver owns — the AccountRegistry the Pool binds to, and the ClaimFPC block the
   * FPCFunder bakes. The prefix comes from the resolver's own configuration, not from this class. */
  private resolverParam(key: string): string {
    return `${resolverLayerConfigFor(this.env).resolver.paramPrefix}/${key}`;
  }
  /** /oxide/<env>/relayer/versions/<version>/<key>. The relayer is version-scoped — two versions'
   * relayers run side by side through a migration — but it is a deployable of its own, so its
   * per-version inputs sit in its space and not in the protocol's version space. That is what lets
   * the relayer's deploy role be granted on them without seeing the version's L2 account secrets. */
  relayerVersionParam(key: string): string {
    return `${resolverLayerConfigFor(this.env).relayer.paramPrefix}/versions/${this.version}/${key}`;
  }
  /** /oxide/<env>/keys/<id>/<key> — published by the `30-keys` stack, one entry per manifest key. */
  keyParam(id: string, key: string): string {
    return `${this.prefix}/keys/${id}/${key}`;
  }
  private secretId(key: string): string {
    return `oxide/${this.env}/${key}`;
  }

  // ── SSM primitives ──────────────────────────────────────────────────────────

  private async getOptional(name: string): Promise<string | undefined> {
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

  /** Which ledger this store owns. A release's, so `resolverLedger` cannot be built over it. */
  readonly ledgerScope = 'version' as const;

  /** Read an optional version-scoped parameter by key (generic sibling of the typed getters). */
  getParam(key: string): Promise<string | undefined> {
    return this.getOptional(this.versionParam(key));
  }

  /** Write a version-scoped parameter by key (generic sibling of the typed setters). */
  putParam(key: string, value: string): Promise<void> {
    return this.put(this.versionParam(key), value);
  }

  /**
   * Write a version-scoped parameter only if it is absent, returning false when it already exists. This is the
   * one compare-and-set SSM offers, and it is what the ledger claims a task with.
   */
  async putParamIfAbsent(key: string, value: string): Promise<boolean> {
    try {
      await this.put(this.versionParam(key), value, false, false);
      return true;
    } catch (err: unknown) {
      if (isParameterAlreadyExists(err)) {
        return false;
      }
      throw err;
    }
  }

  /** Delete a version-scoped parameter. Tolerates an already-absent parameter (returns false). */
  async deleteParam(key: string): Promise<boolean> {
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

  /** Delete each version-scoped key in turn, returning the full parameter names actually removed. */
  async clearVersionParams(keys: readonly string[]): Promise<string[]> {
    const cleared: string[] = [];
    for (const key of keys) {
      if (await this.deleteParam(key)) {
        cleared.push(this.versionParam(key));
      }
    }
    return cleared;
  }

  // ── Shared L1 handles (read-only here) ──────────────────────────────────────

  chainId(): Promise<string> {
    return this.getRequiredShared(this.l1Param('chain-id'));
  }
  /**
   * Write a shared L1 handle. The shared L1 deploy normally owns these; this exists for the import
   * subcommand, which re-homes another env's handles into this one.
   */
  putL1Param(key: string, value: string): Promise<void> {
    return this.put(this.l1Param(key), value);
  }
  /** The bridge underlying. `token-address` is the canonical key; `test-token-address` is the
   *  legacy fallback envs deployed before the rename still carry. */
  async token(): Promise<string> {
    const value =
      (await this.getOptional(this.l1Param('token-address'))) ??
      (await this.getOptional(this.l1Param('test-token-address')));
    if (!value) {
      throw new Error(
        `missing shared handle ${this.l1Param('token-address')} — run the shared L1 deploy (deploy/contracts.sh) first.`,
      );
    }
    return value;
  }
  /** The network's Chainlink ETH/USD feed the subsidy managers are bound to. */
  async priceFeed(): Promise<string> {
    const value = await this.getOptional(this.l1Param('price-feed'));
    if (!value) {
      throw new Error(
        `missing shared handle ${this.l1Param('price-feed')} — run the shared L1 deploy (deploy/contracts.sh) ` +
          'first (or write the SSM parameter directly for an already-deployed env).',
      );
    }
    return value;
  }
  /** The resolver AccountRegistry the Pool binds to as the sole issuer of depositing SIPAs. */
  accountRegistry(): Promise<string> {
    return this.getRequiredShared(this.resolverParam('account-registry'));
  }
  certManager(): Promise<string> {
    return this.getRequiredShared(this.l1Param('cert-manager'));
  }
  nitroValidator(): Promise<string> {
    return this.getRequiredShared(this.l1Param('nitro-validator'));
  }
  /** Optional read of a shared L1 handle by key. */
  optionalL1(key: string): Promise<string | undefined> {
    return this.getOptional(this.l1Param(key));
  }

  // ── Shared infra handles (read-only here) ───────────────────────────────────

  deployRoleArn(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('deploy-role-arn'));
  }
  ecrTeeUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-tee-uri'));
  }
  ecrProxyUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-tee-proxy-uri'));
  }
  /** The env manifest handles, written by the infra bootstrap. */
  envManifestBucket(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('env-manifest-bucket'));
  }
  envManifestCloudfrontId(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('env-manifest-cloudfront-id'));
  }
  ecrRouterUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-tee-router-uri'));
  }
  ecrRegistrarUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-tee-registrar-uri'));
  }
  teeHostInstanceProfileArn(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('tee-host/instance-profile-arn'));
  }
  fleetCloudMapNamespaceName(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('fleet/cloudmap-namespace-name'));
  }

  /** The tee-fleet substrate handles the account bootstrap wrote (infra/modules/tee-fleet). */
  async fleetShared(): Promise<FleetShared> {
    const [
      eifBucket,
      ecsCluster,
      namespaceId,
      namespaceName,
      albSecurityGroupId,
      routerSecurityGroupId,
      routerTaskRoleArn,
      routerExecutionRoleArn,
      registrarRoleArn,
      registrarSecurityGroupId,
      hostSecurityGroupId,
      teeHostAmiId,
      alarmsTopicArn,
      webAclArn,
      subnetIds,
      privateSubnetIds,
      otelCollectorEndpoint,
    ] = await Promise.all([
      this.getRequiredShared(this.sharedParam('fleet/eif-bucket')),
      this.getRequiredShared(this.sharedParam('fleet/ecs-cluster')),
      this.getRequiredShared(this.sharedParam('fleet/cloudmap-namespace-id')),
      this.fleetCloudMapNamespaceName(),
      this.getRequiredShared(this.sharedParam('fleet/alb-security-group-id')),
      this.getRequiredShared(this.sharedParam('fleet/router-security-group-id')),
      this.getRequiredShared(this.sharedParam('fleet/router-task-role-arn')),
      this.getRequiredShared(this.sharedParam('fleet/router-execution-role-arn')),
      this.getRequiredShared(this.sharedParam('fleet/registrar-role-arn')),
      this.getRequiredShared(this.sharedParam('fleet/registrar-security-group-id')),
      this.getRequiredShared(this.sharedParam('fleet/host-security-group-id')),
      this.getRequiredShared(this.sharedParam('tee-host/ami')),
      this.getRequiredShared(this.sharedParam('fleet/alarms-topic-arn')),
      this.getRequiredShared(this.sharedParam('fleet/web-acl-arn')),
      this.getRequiredShared(this.sharedParam('fleet/subnet-ids')),
      this.getRequiredShared(this.sharedParam('fleet/private-subnet-ids')),
      this.getRequiredShared(this.sharedParam('otel/collector-endpoint')),
    ]);
    return {
      eifBucket,
      ecsCluster,
      namespaceId,
      namespaceName,
      albSecurityGroupId,
      routerSecurityGroupId,
      routerTaskRoleArn,
      routerExecutionRoleArn,
      registrarRoleArn,
      registrarSecurityGroupId,
      hostSecurityGroupId,
      teeHostAmiId,
      alarmsTopicArn,
      webAclArn,
      subnetIds: subnetIds.split(','),
      privateSubnetIds: privateSubnetIds.split(','),
      otelCollectorEndpoint,
    };
  }

  // ── Version seed inputs (read-only here; written by `seed`) ──────────────────

  /** Env-scoped: an environment targets one Aztec network. What varies per version is the pin below. */
  async aztecNodeUrl(): Promise<string> {
    const param = this.resolverParam('aztec-node-url');
    const value = await this.getOptional(param);
    if (!value) {
      throw new Error(
        `no Aztec node for '${this.env}' — set it: oxide resolver contracts --env ${this.env} --aztec-node-url <url>`,
      );
    }
    return value;
  }
  /** The optional rollup-version drift pin. Empty string = no pin (track live). */
  async rollupVersionPin(): Promise<string> {
    return (await this.getOptional(this.versionParam(SEED_INPUT_KEYS.rollupVersion))) ?? '';
  }
  /** Optional fee-juice bridge amount (base units, decimal string). */
  getFeeJuiceBridgeAmount(): Promise<string | undefined> {
    return this.getOptional(this.versionParam(SEED_INPUT_KEYS.feeJuiceBridgeAmount));
  }
  async seedInputs(): Promise<{ rollupVersion?: string }> {
    const rollupVersion = await this.getOptional(this.versionParam(SEED_INPUT_KEYS.rollupVersion));
    return { rollupVersion };
  }
  /** The beneficiary this version's FPCFunder actually baked, recorded by `portal-contracts`. Exists to
   *  publish per-version provenance and to expose a stranded funder as a diff against the env record. */
  async getFpcBeneficiary(): Promise<string | undefined> {
    const value = (await this.getOptional(this.versionParam(FPC_BENEFICIARY_KEY)))?.trim();
    if (value && !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`SSM ${this.versionParam(FPC_BENEFICIARY_KEY)} is not a bytes32 0x hex value.`);
    }
    return value || undefined;
  }
  writeFpcBeneficiary(value: string): Promise<void> {
    return this.put(this.versionParam(FPC_BENEFICIARY_KEY), value);
  }
  /** The env's ClaimFPC block, as JSON. Read here rather than parsed so a version's publish step can
   *  forward the publishable half without this class owning the record's shape. */
  claimFpc(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('claim-fpc'));
  }
  async writeSeedInputs(input: { rollupVersion?: string; feeJuiceBridgeAmount?: string }): Promise<void> {
    if (input.rollupVersion) {
      await this.put(this.versionParam(SEED_INPUT_KEYS.rollupVersion), input.rollupVersion);
    }
    if (input.feeJuiceBridgeAmount) {
      await this.put(this.versionParam(SEED_INPUT_KEYS.feeJuiceBridgeAmount), input.feeJuiceBridgeAmount);
    }
  }

  // ── Fee-juice pending claim (crash-safe bridge → claim resume point) ──────────

  /** Role-scoped: a claim's L1→L2 message names its recipient, so one role's crashed bridge must
   *  never be resumed as another's. */
  private feeJuicePendingClaimKey(role: VersionL2AccountRole): string {
    return role === 'operator' ? 'fee-juice-pending-claim' : `${role}-fee-juice-pending-claim`;
  }

  /** The role's fee-juice claim slot, held as a SecureString: the claim secret is spend authority
   *  over the bridged funds until claimed. */
  claimStore(role: VersionL2AccountRole): ClaimStore {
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
        await this.deleteParam(key);
      },
    };
  }

  // ── Relayer key (version-scoped L1 signer, seeded by `seed --relayer-key`) ───

  /** The version's relayer L1 private key, or undefined until seeded. */
  async getRelayerKey(): Promise<string | undefined> {
    const param = this.relayerVersionParam(SEED_INPUT_KEYS.relayerKey);
    const value = (await this.getOptional(param))?.trim();
    if (value && !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`SSM ${param} is not a 32-byte 0x hex private key.`);
    }
    return value || undefined;
  }

  /** The version's relayer L1 private key; pointed error until seeded. */
  async relayerKey(): Promise<string> {
    const value = await this.getRelayerKey();
    if (!value) {
      throw new Error(
        `no relayer key for '${this.version}' — seed one: oxide relayer seed --env ${this.env} ` +
          `--version ${this.version} --relayer-key 0x…`,
      );
    }
    return value;
  }

  getRelayerAddress(): Promise<string | undefined> {
    return this.getOptional(this.relayerVersionParam(SEED_INPUT_KEYS.relayerAddress));
  }

  /** Key as SecureString, derived address alongside so reads never need the key. The SecureString
   *  takes no KeyId, so it is encrypted under the account's `alias/aws/ssm` key like every other
   *  SecureString here — the relayer's CMK covers its image repository and its host volumes. */
  async writeRelayerKey(key: string, address: string): Promise<void> {
    await this.put(this.relayerVersionParam(SEED_INPUT_KEYS.relayerKey), key, true);
    await this.put(this.relayerVersionParam(SEED_INPUT_KEYS.relayerAddress), address);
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

  // ── KMS signing keys ────────────────────────────────────────────────────────
  //
  // Published by the `30-keys` bootstrap stack, one pair per provisioned manifest entry. Both reads
  // are optional on purpose: an env whose keys stack has not been applied has no such parameters,
  // and every consumer keeps its Secrets Manager path until the whole estate has moved — so a
  // missing key handle degrades to the raw-key path rather than failing a deploy.

  /** KMS key ARN for a manifest key id, or undefined when `30-keys` has not been applied here. */
  signingKeyArn(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'arn'));
  }

  /**
   * The address the key derives, published alongside the ARN. Read it rather than deriving it from
   * key material: it is what a signer asserts its recovered address against, and it lets a caller
   * that only needs the address avoid touching a key at all.
   */
  signingKeyAddress(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'address'));
  }

  /** The role a signer must assume to use this key, when its manifest declares human signers. Absent for
   *  every other key, which the ambient session reaches directly. */
  signingKeySignerRoleArn(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'signer-role-arn'));
  }

  /** Prefer `deployerAccount(state)`, which uses the KMS key when one is provisioned. */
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
      throw new Error(`Secret ${id} has no SecretString. Seed via deploy/secrets.sh.`);
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 32-byte 0x-prefixed hex private key.`);
    }
    return value;
  }

  async etherscanApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.secretId('etherscan-api-key')))?.trim() || undefined;
  }

  private async getSecret(id: string): Promise<string | undefined> {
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

  // ── Version outputs (read/write) ────────────────────────────────────────────

  getPortal(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('portal'));
  }
  setPortal(address: string): Promise<void> {
    return this.put(this.versionParam('portal'), address);
  }

  async getVerifiers(): Promise<RefundVerifiers | undefined> {
    const raw = await this.getOptional(this.versionParam('verifiers'));
    return raw ? (JSON.parse(raw) as RefundVerifiers) : undefined;
  }
  setVerifiers(v: RefundVerifiers): Promise<void> {
    return this.put(this.versionParam('verifiers'), JSON.stringify(v));
  }

  async getAztecDeployment(): Promise<AztecDeployment | undefined> {
    const raw = await this.getOptional(this.versionParam('aztec-deployment'));
    return raw ? (JSON.parse(raw) as AztecDeployment) : undefined;
  }
  setAztecDeployment(d: AztecDeployment): Promise<void> {
    return this.put(this.versionParam('aztec-deployment'), JSON.stringify(d));
  }

  /**
   * The proven L2 checkpoint at portal-deploy time. A general "when did this deployment go live" marker: no
   * transfer, deposit, or withdrawal for this version can predate it. Absent for versions deployed before
   * this was recorded, and while nothing is proven.
   */
  async getDeploymentStartCheckpoint(): Promise<number | undefined> {
    const raw = await this.getOptional(this.versionParam('deployment-start-checkpoint'));
    return raw === undefined ? undefined : Number(raw);
  }
  setDeploymentStartCheckpoint(checkpoint: number): Promise<void> {
    return this.put(this.versionParam('deployment-start-checkpoint'), String(checkpoint));
  }

  getL2Token(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('l2-token'));
  }
  setL2Token(address: string): Promise<void> {
    return this.put(this.versionParam('l2-token'), address);
  }

  /** The version's Atlatl Pool — the resolver record is re-pointed at this once the version exists. */
  getPool(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('pool'));
  }
  setPool(address: string): Promise<void> {
    return this.put(this.versionParam('pool'), address);
  }
  /** The DepositSubsidyManager — the relayer's deposit sweeps read its gas-priced top-up. */
  getDepositSubsidyManager(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('deposit-subsidy-manager'));
  }
  setDepositSubsidyManager(address: string): Promise<void> {
    return this.put(this.versionParam('deposit-subsidy-manager'), address);
  }
  /** The WithdrawalSubsidyManager — pays the fixed profit on withdrawal + prover batches. */
  getWithdrawalSubsidyManager(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('withdrawal-subsidy-manager'));
  }
  setWithdrawalSubsidyManager(address: string): Promise<void> {
    return this.put(this.versionParam('withdrawal-subsidy-manager'), address);
  }
  /** The permissionless OperationExecutor relayers submit broadcast L1 operations through. */
  getOperationExecutor(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('operation-executor'));
  }
  setOperationExecutor(address: string): Promise<void> {
    return this.put(this.versionParam('operation-executor'), address);
  }
  /** The FirstProverProofSubmitter — prover nodes target it (PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS)
   * so a proof captures first-prover status in the Pool atomically with its submission. */
  getFirstProverProofSubmitter(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('first-prover-proof-submitter'));
  }
  setFirstProverProofSubmitter(address: string): Promise<void> {
    return this.put(this.versionParam('first-prover-proof-submitter'), address);
  }
  /** The FPCFunder — receives the portal's FPC funding cut and converts it into fee juice. */
  getFpcFunder(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('fpc-funder'));
  }
  setFpcFunder(address: string): Promise<void> {
    return this.put(this.versionParam('fpc-funder'), address);
  }

  getPcr0(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('pcr0'));
  }
  setPcr0(pcr0: string): Promise<void> {
    return this.put(this.versionParam('pcr0'), pcr0);
  }

  getEnclaveUrl(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('enclave-url'));
  }
  setEnclaveUrl(url: string): Promise<void> {
    return this.put(this.versionParam('enclave-url'), url);
  }

  async getFleet(): Promise<FleetOutputs | undefined> {
    const value = await this.getOptional(this.versionParam('fleet'));
    return value ? (JSON.parse(value) as FleetOutputs) : undefined;
  }
  setFleet(fleet: FleetOutputs): Promise<void> {
    return this.put(this.versionParam('fleet'), JSON.stringify(fleet));
  }

  // ── L2 accounts (address + secret pair per role) ─────────────────────────────

  l2AccountParam(role: VersionL2AccountRole): string {
    return this.versionParam(`l2-${role}-account`);
  }
  l2AccountSecretParam(role: VersionL2AccountRole): string {
    return this.versionParam(`l2-${role}-account-secret`);
  }

  getL2AccountAddress(role: VersionL2AccountRole): Promise<string | undefined> {
    return this.getOptional(this.l2AccountParam(role));
  }

  async getL2AccountSecret(role: VersionL2AccountRole): Promise<{ secret: string; salt: string } | undefined> {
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

  /**
   * Pin a freshly-deployed L2 account. Address first (plain String), then the secret material
   * (SecureString). Both with Overwrite=false so a concurrent-init race fails loudly on the second
   * writer rather than silently blessing whichever runner got there last.
   */
  async writeL2Account(role: VersionL2AccountRole, account: CachedL2Account): Promise<void> {
    await this.put(this.l2AccountParam(role), account.address, false, false);
    await this.put(
      this.l2AccountSecretParam(role),
      JSON.stringify({ secret: account.secret, salt: account.salt }),
      true,
      false,
    );
  }

  /** Re-point the address pin at what the secret derives today; the secret is untouched. */
  async repinL2AccountAddress(role: VersionL2AccountRole, address: string): Promise<void> {
    await this.put(this.l2AccountParam(role), address);
  }

  // ── Predicates (the idempotency model) ──────────────────────────────────────

  async hasPortal(): Promise<boolean> {
    return Boolean(await this.getPortal());
  }
  async hasL2Token(): Promise<boolean> {
    return Boolean(await this.getL2Token());
  }

  // ── Aggregate deployment tuple (for the env-manifest step) ───────────────────

  async readDeployment(): Promise<VersionDeployment> {
    const [
      portal,
      pool,
      depositSubsidyManager,
      withdrawalSubsidyManager,
      l2Token,
      verifiers,
      pcr0,
      enclaveUrl,
      aztecDeployment,
    ] = await Promise.all([
      this.getRequired(this.versionParam('portal')),
      this.getRequired(this.versionParam('pool')),
      this.getRequired(this.versionParam('deposit-subsidy-manager')),
      this.getRequired(this.versionParam('withdrawal-subsidy-manager')),
      this.getRequired(this.versionParam('l2-token')),
      this.getRequired(this.versionParam('verifiers')),
      this.getRequired(this.versionParam('pcr0')),
      this.getRequired(this.versionParam('enclave-url')),
      this.getRequired(this.versionParam('aztec-deployment')),
    ]);
    // The relayer belongs to the resolver unit, so it may not exist yet (or ever) when the
    // protocol deploy publishes. Publish the address when it is seeded and omit it otherwise.
    const relayerAddress = await this.getRelayerAddress();
    const operationExecutor = await this.getOperationExecutor();
    const firstProverProofSubmitter = await this.getFirstProverProofSubmitter();
    const fpcFunder = await this.getFpcFunder();
    const fpcBeneficiary = await this.getFpcBeneficiary();
    const v = JSON.parse(verifiers) as RefundVerifiers;
    const d = JSON.parse(aztecDeployment) as AztecDeployment;
    return {
      portal,
      pool,
      depositSubsidyManager,
      withdrawalSubsidyManager,
      l2Token,
      frozenNotesRefundVerifier: v.frozenNotes,
      frozenDepositRefundVerifier: v.frozenDeposit,
      unprocessedDepositRefundVerifier: v.unprocessedDeposit,
      pcr0,
      enclaveUrl,
      rollupVersion: d.rollupVersion,
      ...(relayerAddress ? { relayerAddress } : {}),
      ...(operationExecutor ? { operationExecutor } : {}),
      ...(firstProverProofSubmitter ? { firstProverProofSubmitter } : {}),
      ...(fpcFunder ? { fpcFunder } : {}),
      ...(fpcBeneficiary ? { fpcBeneficiary } : {}),
    };
  }
}

export function isParameterNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ParameterNotFound';
}

export function isParameterAlreadyExists(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ParameterAlreadyExists';
}

export function isSecretNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ResourceNotFoundException';
}
