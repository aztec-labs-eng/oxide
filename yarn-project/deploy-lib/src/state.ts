import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import type { ClaimStore, FeeJuicePendingClaim } from './fee_juice.js';
import { type RuntimeInputs, parseRuntimeInputs, runtimeValue } from './runtime_inputs.js';

/**
 * The single SSM-backed state repository for the per-version deploy. Every parameter name, read, and
 * write goes through here, so a laptop run and a CI run touch byte-identical state and the deploy's
 * idempotency model lives in one typed place.
 *
 * Layout (the deployment env is one of `dev` / `staging` / `prod`):
 *   /oxide/<deployment-env>/l1/*            shared L1 handles, read-only here (written by oxide-infra)
 *   /oxide/<deployment-env>/shared/*        shared infra handles, read-only here
 *   /oxide/<deployment-env>/versions/<v>/*  this version's seed inputs (read) + deploy outputs (read/write)
 *
 * Secrets (Secrets Manager): the L1 RPC URL (embeds a provider API key) and the portal deployer key.
 */

export type DeploymentEnv = 'dev' | 'staging' | 'prod';

const DEFAULT_REGION = 'us-east-1';

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive whole number, got '${value}'.`);
  }
  return parsed;
}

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
  /** Libraries forge linked into the verifiers at the broadcast, as `path:Name:0xaddress`, for explorer verification. */
  libraries?: string[];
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
  /** Minutes without a healthy, non-draining TEE that make the availability alarm active. */
  teeUnavailableMinutes: number;
  /** TEE target 5xx responses in one evaluation window that make the failure alarm active. */
  teeFailureCount: number;
  /** Evaluation window in minutes for TEE target 5xx responses. */
  teeFailureWindowMinutes: number;
  /** Regional WAF Web ACL associated with each version's ALB (managed geo-block). */
  webAclArn: string;
  /** Public subnets: the ALB and the router tasks. */
  subnetIds: string[];
  /** Private subnets (no public IPs, NAT egress): the fleet hosts and the registrar Lambda. */
  privateSubnetIds: string[];
  /** Wildcard certificate covering <version>.<domainName>. */
  certificateArn?: string;
  /** Public hosted zone where per-version fleet records live. */
  hostedZoneId?: string;
  /** Apex domain beneath which per-version fleet records are created. */
  domainName?: string;
  /** Full OTLP/HTTP metrics URL of the env's private OTel collector; injected into producer task
   *  definitions verbatim as OTEL_EXPORTER_OTLP_METRICS_ENDPOINT. */
  otelCollectorEndpoint: string;
}

/** Per-version fleet handles, written by 03-enclave-fleet and deleted by teardown. */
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
  /** Persisted so teardown can remove DNS even if the shared account handles later disappear. */
  dnsHostname?: string;
  dnsHostedZoneId?: string;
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
  // Retired keys of versions deployed before the deposit gateway was purged, before the withdrawal
  // subsidy manager split in two and before the deposit subsidy manager was renamed; cleared so a stale
  // address cannot resolve on a later deploy of the same version.
  'deposit-gateway',
  'pool',
  'withdrawal-subsidy-manager',
  'deposit-subsidy-manager',
  'deposit-subsidy',
  'withdrawal-subsidy',
  'prover-subsidy',
  'operation-executor',
  'plain-withdrawal-executor',
  'first-prover-proof-submitter',
  'deposit-sipa-implementation',
  'registration-sipa-implementation',
  'update-metadata-sipa-implementation',
  'fpc-funder',
  'fpc-beneficiary',
  'fpc-beneficiary-salt',
  'verifiers',
  'aztec-deployment',
  'l2-token',
  'l2-instantiation',
  'l2-broadcaster',
] as const;

/**
 * The one-time per-version seed inputs `seed` writes before a version's first deploy — the values a
 * deploy can't discover for itself. `feeJuiceBridgeAmount` sizes the L1→L2 fee-juice bridge (optional;
 * defaults apply); `rollupVersion` is the optional drift pin. `relayerKey` is the version's L1 relayer
 * signer (funded by hand; its derived `relayerAddress` is published in the deployment env manifest).
 * `fpcBeneficiary` is the bytes32 L2 address the version's FPCFunder deposits fee juice to — derived by 01-l1
 * from the deployment env's ClaimFPC inputs (see {@link CLAIM_FPC_KEYS}), not seeded by hand; `fpcBeneficiarySalt`
 * is the salt that derivation landed on. `swapEscrowFactory` is the standalone L1 SwapEscrowFactory
 * (`script/DeploySwapOnWithdraw.s.sol`), seeded after its forge deploy so the manifest can carry it. Keyed by
 * role so callers name an input rather than re-typing its SSM suffix.
 */
export const SEED_INPUT_KEYS = {
  aztecNodeUrl: 'aztec-node-url',
  rollupVersion: 'rollup-version',
  relayerKey: 'relayer-key',
  relayerAddress: 'relayer-address',
  feeJuiceBridgeAmount: 'fee-juice-bridge-amount',
  fpcBeneficiary: 'fpc-beneficiary',
  fpcBeneficiarySalt: 'fpc-beneficiary-salt',
  swapEscrowFactory: 'swap-escrow-factory',
} as const;

/** Deployment-env-shared inputs the ClaimFPC counterfactual (the FPC beneficiary) is derived from: the contract
 *  class id, the poseidon hash of the claim password, and the salt. 01-l1 refuses a salt whose address was
 *  already baked against retired eligibility constants; re-seed a new one to move on. */
export const CLAIM_FPC_KEYS = {
  classId: 'claim-fpc/class-id',
  passwordHash: 'claim-fpc/password-hash',
  salt: 'claim-fpc/salt',
} as const;

export interface ClaimFpcInputs {
  classId: string;
  passwordHash: string;
  salt: string;
}

/** One `(beneficiary, portal)` pair a 01-l1 broadcast baked in. Env-scoped, not version-scoped:
 *  teardown clears version params, and this log has to outlive the bringup it records. */
export interface FpcBeneficiaryBurn {
  beneficiary: string;
  /** ClaimFPC salt the beneficiary was derived with. Absent on bakes that predate derivation. */
  salt?: string;
  portal: string;
  fpcFunder: string;
  version: string;
  /** NameRegistry live at the bake. ClaimFPC's configure binds its EIP-712 domain separator. */
  nameRegistry?: string;
  /** `NameRegistry.domainOwner` at the bake. Rotatable in place, so it is read, not inferred. */
  domainOwner?: string;
}

/** Shared key holding the JSON `FpcBeneficiaryBurn[]`. A String param caps at 4096 chars, so this
 *  log holds roughly twenty bringups per deployment env before it needs an Advanced tier. */
export const FPC_BENEFICIARY_BURNS_KEY = 'fpc-beneficiary-burns';

/** The L2 accounts a version provisions: `operator` sends the registration txs, `resolver` is the
 *  account resolver-service broadcasts new SIPA from. Each gets its own version-scoped SSM pair. */
export type L2AccountRole = 'operator' | 'resolver';

/** A version's L2 account keypair, pinned so every run of that version reuses one account per role. */
export interface CachedL2Account {
  address: string;
  /** Hex-encoded Fr. */
  secret: string;
  /** Hex-encoded Fr. */
  salt: string;
}

/** The per-version deployment tuple the deployment-env-manifest step publishes. The env-wide handles (token,
 *  certManager, nitroValidator, chain id) are read from the env's SSM scope and written into the same entry. */
export interface VersionDeployment {
  portal: string;
  depositSubsidy: string;
  withdrawalSubsidy: string;
  proverSubsidy: string;
  l2Token: string;
  l2Broadcaster: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  pcr0: string;
  enclaveUrl: string;
  rollupVersion: string;
  /** L1 EOA this version's relayer signs with; published so operators can fund it. Absent on deployment envs
   *  whose profile has no first-party relayer. */
  relayerAddress?: string;
  /** The version's OperationExecutor; relayers default their l1-operations mode to it. Absent on
   *  versions that predate it. */
  operationExecutor?: string;
  plainWithdrawalExecutor?: string;
  /** The version's FirstProverProofSubmitter; prover nodes target it so a proof captures first-prover
   *  status in the Portal. Absent on versions that predate it. */
  firstProverProofSubmitter?: string;
  /** The version's deposit-intent SIPA implementation. New resolutions against this version's Portal are predicted
   *  against it, and it fixes which portal those SIPAs settle into and the sweep fee they pay. Absent on versions
   *  deployed before the implementations were recorded. */
  depositSIPAImplementation?: string;
  /** The version's registration-intent SIPA implementation; a registration SIPA is a clone of this one. Absent on
   *  versions deployed before the implementations were recorded. */
  registrationSIPAImplementation?: string;
  updateMetadataSIPAImplementation?: string;
  /** The version's FPCFunder; receives the portal's FPC funding cut. Absent on versions that predate it. */
  fpcFunder?: string;
  /** bytes32 L2 address the version's FPCFunder deposits fee juice to. Absent on versions that predate it. */
  fpcBeneficiary?: string;
  /** ClaimFPC salt `fpcBeneficiary` was derived with; zkmoney deploys ClaimFPC at it. Absent before derivation. */
  fpcBeneficiarySalt?: string;
  /** The L1 `SwapEscrowFactory` wallets route swap-on-withdraw through. Seeded after the standalone forge
   *  deploy (`seed --swap-escrow-factory`); absent until then, which the wallet reads as swaps off. */
  swapEscrowFactory?: string;
}

/**
 * Typed view of one version's deploy state. Construct with {@link VersionState.forDev} (real AWS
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
   * `/oxide/<deployment-env>/…` and `oxide/<deployment-env>/…`). An optional named AWS profile reads the
   * deployment env from another account (the import subcommand's cross-account source). */
  static forDeploymentEnv(deploymentEnv: DeploymentEnv, version: string, profile?: string): VersionState {
    const credentials = cliCredentialProvider(profile);
    return new VersionState(
      version,
      new SSMClient({ region: DEFAULT_REGION, credentials }),
      new SecretsManagerClient({ region: DEFAULT_REGION, credentials }),
      deploymentEnv,
    );
  }

  /** Build a `VersionState` with real `dev` AWS clients in us-east-1. */
  static forDev(version: string): VersionState {
    return VersionState.forDeploymentEnv('dev', version);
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

  /** Read an optional version-scoped parameter by key (generic sibling of the typed getters). */
  getVersionParam(key: string): Promise<string | undefined> {
    return this.getOptional(this.versionParam(key));
  }

  /** Write a version-scoped parameter by key (generic sibling of the typed setters). */
  putVersionParam(key: string, value: string, overwrite = true): Promise<void> {
    return this.put(this.versionParam(key), value, false, overwrite);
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

  /** Delete each version-scoped key in turn, returning the full parameter names actually removed. */
  async clearVersionParams(keys: readonly string[]): Promise<string[]> {
    const cleared: string[] = [];
    for (const key of keys) {
      if (await this.deleteVersionParam(key)) {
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
   * subcommand, which re-homes another deployment env's handles into this one.
   */
  putL1Param(key: string, value: string): Promise<void> {
    return this.put(this.l1Param(key), value);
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
  /** The network's Chainlink ETH/USD feed the subsidy contracts are bound to. */
  async priceFeed(): Promise<string> {
    const value = await this.getOptional(this.l1Param('price-feed'));
    if (!value) {
      throw new Error(
        `missing shared handle ${this.l1Param('price-feed')} — run the shared L1 deploy (infra/scripts/shared-l1.sh) ` +
          'first (or write the SSM parameter directly for an already-deployed deployment env).',
      );
    }
    return value;
  }
  /** The deployment-env-level SIPAFactory that acts as the sole issuer of depositing SIPAs, and the owner
   *  of the blessed set this version's implementations are added to. */
  sipaFactory(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('sipa-factory'));
  }
  /** The deployment-env-level NameRegistry whose `resolver` authenticates the SIPA callers, and which each
   *  registration-intent implementation pins. */
  nameRegistry(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('name-registry'));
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

  ecrTeeUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-tee-uri'));
  }
  ecrProxyUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-tee-proxy-uri'));
  }
  /** The deployment-env manifest handles, written by the infra bootstrap. */
  deploymentEnvManifestBucket(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('deployment-env-manifest-bucket'));
  }
  deploymentEnvManifestCloudfrontId(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('deployment-env-manifest-cloudfront-id'));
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
  fleetEifBucket(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('fleet/eif-bucket'));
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
      teeUnavailableMinutes,
      teeFailureCount,
      teeFailureWindowMinutes,
      webAclArn,
      subnetIds,
      privateSubnetIds,
      certificateArn,
      hostedZoneId,
      domainName,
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
      this.getRequiredShared(this.sharedParam('fleet/alert-tee-unavailable-minutes')),
      this.getRequiredShared(this.sharedParam('fleet/alert-tee-failure-count')),
      this.getRequiredShared(this.sharedParam('fleet/alert-tee-failure-window-minutes')),
      this.getRequiredShared(this.sharedParam('fleet/web-acl-arn')),
      this.getRequiredShared(this.sharedParam('fleet/subnet-ids')),
      this.getRequiredShared(this.sharedParam('fleet/private-subnet-ids')),
      this.getOptional(this.sharedParam('fleet/acm-certificate-arn')),
      this.getOptional(this.sharedParam('fleet/route53-zone-id')),
      this.getOptional(this.sharedParam('fleet/domain-name')),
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
      teeUnavailableMinutes: positiveInteger(teeUnavailableMinutes, 'fleet alert TEE unavailable minutes'),
      teeFailureCount: positiveInteger(teeFailureCount, 'fleet alert TEE failure count'),
      teeFailureWindowMinutes: positiveInteger(teeFailureWindowMinutes, 'fleet alert TEE failure window minutes'),
      webAclArn,
      subnetIds: subnetIds.split(','),
      privateSubnetIds: privateSubnetIds.split(','),
      certificateArn,
      hostedZoneId,
      domainName,
      otelCollectorEndpoint,
    };
  }

  // ── Version seed inputs (read-only here; written by `seed`) ──────────────────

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

  getSeededAztecNodeUrl(): Promise<string | undefined> {
    return this.getOptional(this.versionParam(SEED_INPUT_KEYS.aztecNodeUrl));
  }
  /** The version's FPC beneficiary (bytes32 L2 address), or undefined until seeded. */
  async getFpcBeneficiary(): Promise<string | undefined> {
    const value = (await this.getOptional(this.versionParam(SEED_INPUT_KEYS.fpcBeneficiary)))?.trim();
    if (value && !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`SSM ${this.versionParam(SEED_INPUT_KEYS.fpcBeneficiary)} is not a bytes32 0x hex value.`);
    }
    return value || undefined;
  }
  /** The version's FPC beneficiary; pointed error until 01-l1 has derived it. */
  async fpcBeneficiary(): Promise<string> {
    const value = await this.getFpcBeneficiary();
    if (!value) {
      throw new Error(`no FPC beneficiary for '${this.version}' — 01-l1 derives it; run the L1 step first.`);
    }
    return value;
  }
  getFpcBeneficiarySalt(): Promise<string | undefined> {
    return this.getOptional(this.versionParam(SEED_INPUT_KEYS.fpcBeneficiarySalt));
  }
  async writeFpcBeneficiary(beneficiary: string, salt: string): Promise<void> {
    await this.put(this.versionParam(SEED_INPUT_KEYS.fpcBeneficiary), beneficiary);
    await this.put(this.versionParam(SEED_INPUT_KEYS.fpcBeneficiarySalt), salt);
  }

  /** The deployment env's ClaimFPC inputs, or undefined until all three are seeded. */
  async getClaimFpcInputs(): Promise<ClaimFpcInputs | undefined> {
    const [classId, passwordHash, salt] = await Promise.all([
      this.getOptional(this.sharedParam(CLAIM_FPC_KEYS.classId)),
      this.getOptional(this.sharedParam(CLAIM_FPC_KEYS.passwordHash)),
      this.getOptional(this.sharedParam(CLAIM_FPC_KEYS.salt)),
    ]);
    return classId && passwordHash && salt ? { classId, passwordHash, salt } : undefined;
  }
  /** The ClaimFPC inputs; pointed error until seeded. */
  async claimFpcInputs(): Promise<ClaimFpcInputs> {
    const inputs = await this.getClaimFpcInputs();
    if (!inputs) {
      throw new Error(
        `no ClaimFPC inputs for '${this.deploymentEnv}' — seed them: deploy/deploy seed --deployment-env ` +
          `${this.deploymentEnv} --version ${this.version} --claim-fpc-class-id 0x… --claim-fpc-password-hash 0x… ` +
          `--claim-fpc-salt 0x…`,
      );
    }
    return inputs;
  }
  /** The password hash is a SecureString: a 31-byte ASCII claim password is a feasible offline preimage
   *  search, and the plaintext is what gates ClaimFPC's one-shot `configure`. */
  async writeClaimFpcInputs(inputs: ClaimFpcInputs): Promise<void> {
    await this.put(this.sharedParam(CLAIM_FPC_KEYS.classId), inputs.classId);
    await this.put(this.sharedParam(CLAIM_FPC_KEYS.passwordHash), inputs.passwordHash, true);
    await this.put(this.sharedParam(CLAIM_FPC_KEYS.salt), inputs.salt);
  }

  /** Every beneficiary this deployment env has already baked into a portal; empty before the first 01-l1. */
  async getFpcBeneficiaryBurns(): Promise<FpcBeneficiaryBurn[]> {
    const raw = (await this.getOptional(this.sharedParam(FPC_BENEFICIARY_BURNS_KEY)))?.trim();
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(`SSM ${this.sharedParam(FPC_BENEFICIARY_BURNS_KEY)} is not a JSON array.`);
    }
    return parsed as FpcBeneficiaryBurn[];
  }

  /** Append a burn. Idempotent on `(beneficiary, portal)` so re-running 01-l1 --verify never duplicates. */
  async recordFpcBeneficiaryBurn(burn: FpcBeneficiaryBurn): Promise<void> {
    const burns = await this.getFpcBeneficiaryBurns();
    const already = burns.some(
      b =>
        b.beneficiary?.toLowerCase() === burn.beneficiary.toLowerCase() &&
        b.portal?.toLowerCase() === burn.portal.toLowerCase(),
    );
    if (already) {
      return;
    }
    await this.put(this.sharedParam(FPC_BENEFICIARY_BURNS_KEY), JSON.stringify([...burns, burn]));
  }
  async writeSeedInputs(input: {
    aztecNodeUrl: string;
    rollupVersion?: string;
    feeJuiceBridgeAmount?: string;
  }): Promise<void> {
    await this.put(this.versionParam(SEED_INPUT_KEYS.aztecNodeUrl), input.aztecNodeUrl);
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

  // ── Relayer key (version-scoped L1 signer, seeded by `seed --relayer-key`) ───

  /** The version's relayer L1 private key, or undefined until seeded. */
  async getRelayerKey(): Promise<string | undefined> {
    const value = (await this.getOptional(this.versionParam(SEED_INPUT_KEYS.relayerKey)))?.trim();
    if (value && !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`SSM ${this.versionParam(SEED_INPUT_KEYS.relayerKey)} is not a 32-byte 0x hex private key.`);
    }
    return value || undefined;
  }

  /** The version's relayer L1 private key; pointed error until seeded. */
  async relayerKey(): Promise<string> {
    const value = await this.getRelayerKey();
    if (!value) {
      throw new Error(
        `no relayer key for '${this.version}' — seed one: deploy/deploy seed --deployment-env ${this.deploymentEnv} ` +
          `--version ${this.version} --relayer-key 0x…`,
      );
    }
    return value;
  }

  getRelayerAddress(): Promise<string | undefined> {
    return this.getOptional(this.versionParam(SEED_INPUT_KEYS.relayerAddress));
  }

  /** Key as SecureString, derived address alongside so reads never need the key. */
  async writeRelayerKey(key: string, address: string): Promise<void> {
    await this.put(this.versionParam(SEED_INPUT_KEYS.relayerKey), key, true);
    await this.put(this.versionParam(SEED_INPUT_KEYS.relayerAddress), address);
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

  async etherscanApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.secretId('etherscan-api-key')))?.trim() || undefined;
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

  /** The DepositSubsidy — the relayer's deposit sweeps read its gas-priced top-up. */
  getDepositSubsidy(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('deposit-subsidy'));
  }
  setDepositSubsidy(address: string): Promise<void> {
    return this.put(this.versionParam('deposit-subsidy'), address);
  }
  /** The WithdrawalSubsidy — pays the gas-priced profit on withdrawal and refund flows. */
  getWithdrawalSubsidy(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('withdrawal-subsidy'));
  }
  setWithdrawalSubsidy(address: string): Promise<void> {
    return this.put(this.versionParam('withdrawal-subsidy'), address);
  }
  /** The ProverSubsidy — pays the fixed profit on prover claim batches, from its own reserve. */
  getProverSubsidy(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('prover-subsidy'));
  }
  setProverSubsidy(address: string): Promise<void> {
    return this.put(this.versionParam('prover-subsidy'), address);
  }
  /** The permissionless OperationExecutor relayers submit broadcast L1 operations through. */
  getOperationExecutor(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('operation-executor'));
  }
  setOperationExecutor(address: string): Promise<void> {
    return this.put(this.versionParam('operation-executor'), address);
  }
  getPlainWithdrawalExecutor(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('plain-withdrawal-executor'));
  }
  setPlainWithdrawalExecutor(address: string): Promise<void> {
    return this.put(this.versionParam('plain-withdrawal-executor'), address);
  }
  /** The FirstProverProofSubmitter — prover nodes target it (PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS)
   * so a proof captures first-prover status in the Portal atomically with its submission. */
  getFirstProverProofSubmitter(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('first-prover-proof-submitter'));
  }
  setFirstProverProofSubmitter(address: string): Promise<void> {
    return this.put(this.versionParam('first-prover-proof-submitter'), address);
  }
  /** This version's deposit-intent SIPA implementation: the one new resolutions of this rollup version predict
   *  against, carrying this version's Portal and its sweep fee as immutables. */
  getDepositSIPAImplementation(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('deposit-sipa-implementation'));
  }
  setDepositSIPAImplementation(address: string): Promise<void> {
    return this.put(this.versionParam('deposit-sipa-implementation'), address);
  }
  /** This version's funded metadata-update SIPA implementation. */
  getUpdateMetadataSIPAImplementation(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('update-metadata-sipa-implementation'));
  }
  setUpdateMetadataSIPAImplementation(address: string): Promise<void> {
    return this.put(this.versionParam('update-metadata-sipa-implementation'), address);
  }
  /** This version's registration-intent SIPA implementation; the sibling of the deposit one. */
  getRegistrationSIPAImplementation(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('registration-sipa-implementation'));
  }
  setRegistrationSIPAImplementation(address: string): Promise<void> {
    return this.put(this.versionParam('registration-sipa-implementation'), address);
  }
  /** The FPCFunder — receives the portal's FPC funding cut and converts it into fee juice. */
  getFpcFunder(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('fpc-funder'));
  }
  setFpcFunder(address: string): Promise<void> {
    return this.put(this.versionParam('fpc-funder'), address);
  }
  /** The L1 SwapEscrowFactory wallets route swap-on-withdraw through; undefined until seeded. */
  getSwapEscrowFactory(): Promise<string | undefined> {
    return this.getOptional(this.versionParam(SEED_INPUT_KEYS.swapEscrowFactory));
  }
  setSwapEscrowFactory(address: string): Promise<void> {
    return this.put(this.versionParam(SEED_INPUT_KEYS.swapEscrowFactory), address);
  }
  /** The version's L2 Broadcaster (AztecAddress) — resolver-service enqueues L1 operations through it. */
  getL2Broadcaster(): Promise<string | undefined> {
    return this.getOptional(this.versionParam('l2-broadcaster'));
  }
  setL2Broadcaster(address: string): Promise<void> {
    return this.put(this.versionParam('l2-broadcaster'), address);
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

  /**
   * Pin a freshly-deployed L2 account. Address first (plain String), then the secret material
   * (SecureString). Both with Overwrite=false so a concurrent-init race fails loudly on the second
   * writer rather than silently blessing whichever runner got there last.
   */
  async writeL2Account(role: L2AccountRole, account: CachedL2Account): Promise<void> {
    await this.put(this.l2AccountParam(role), account.address, false, false);
    await this.put(
      this.l2AccountSecretParam(role),
      JSON.stringify({ secret: account.secret, salt: account.salt }),
      true,
      false,
    );
  }

  /** Re-point the address pin at what the secret derives today; the secret is untouched. */
  async repinL2AccountAddress(role: L2AccountRole, address: string): Promise<void> {
    await this.put(this.l2AccountParam(role), address);
  }

  // ── Predicates (the idempotency model) ──────────────────────────────────────

  async hasPortal(): Promise<boolean> {
    return Boolean(await this.getPortal());
  }
  async hasL2Token(): Promise<boolean> {
    return Boolean(await this.getL2Token());
  }

  // ── Aggregate deployment tuple (for the deployment-env-manifest step) ───────────────────

  async readDeployment(opts: { requireRelayer?: boolean } = {}): Promise<VersionDeployment> {
    const requireRelayer = opts.requireRelayer ?? true;
    const [
      portal,
      depositSubsidy,
      withdrawalSubsidy,
      proverSubsidy,
      l2Token,
      l2Broadcaster,
      verifiers,
      pcr0,
      enclaveUrl,
      aztecDeployment,
    ] = await Promise.all([
      this.getRequired(this.versionParam('portal')),
      this.getRequired(this.versionParam('deposit-subsidy')),
      this.getRequired(this.versionParam('withdrawal-subsidy')),
      this.getRequired(this.versionParam('prover-subsidy')),
      this.getRequired(this.versionParam('l2-token')),
      this.getRequired(this.versionParam('l2-broadcaster')),
      this.getRequired(this.versionParam('verifiers')),
      this.getRequired(this.versionParam('pcr0')),
      this.getRequired(this.versionParam('enclave-url')),
      this.getRequired(this.versionParam('aztec-deployment')),
    ]);
    const relayerAddress = await this.getRelayerAddress();
    if (!relayerAddress && requireRelayer) {
      throw new Error(
        `no relayer address for '${this.version}' — seed the relayer key first: deploy/deploy seed ` +
          `--deployment-env ${this.deploymentEnv} --version ${this.version} --relayer-key 0x…`,
      );
    }
    const operationExecutor = await this.getOperationExecutor();
    const plainWithdrawalExecutor = await this.getPlainWithdrawalExecutor();
    const firstProverProofSubmitter = await this.getFirstProverProofSubmitter();
    const depositSIPAImplementation = await this.getDepositSIPAImplementation();
    const registrationSIPAImplementation = await this.getRegistrationSIPAImplementation();
    const updateMetadataSIPAImplementation = await this.getUpdateMetadataSIPAImplementation();
    const fpcFunder = await this.getFpcFunder();
    const fpcBeneficiary = await this.getFpcBeneficiary();
    const fpcBeneficiarySalt = await this.getFpcBeneficiarySalt();
    const swapEscrowFactory = await this.getSwapEscrowFactory();
    const v = JSON.parse(verifiers) as RefundVerifiers;
    const d = JSON.parse(aztecDeployment) as AztecDeployment;
    return {
      portal,
      depositSubsidy,
      withdrawalSubsidy,
      proverSubsidy,
      l2Token,
      l2Broadcaster,
      frozenNotesRefundVerifier: v.frozenNotes,
      frozenDepositRefundVerifier: v.frozenDeposit,
      unprocessedDepositRefundVerifier: v.unprocessedDeposit,
      pcr0,
      enclaveUrl,
      rollupVersion: d.rollupVersion,
      ...(relayerAddress ? { relayerAddress } : {}),
      ...(operationExecutor ? { operationExecutor } : {}),
      ...(plainWithdrawalExecutor ? { plainWithdrawalExecutor } : {}),
      ...(firstProverProofSubmitter ? { firstProverProofSubmitter } : {}),
      ...(depositSIPAImplementation ? { depositSIPAImplementation } : {}),
      ...(registrationSIPAImplementation ? { registrationSIPAImplementation } : {}),
      ...(updateMetadataSIPAImplementation ? { updateMetadataSIPAImplementation } : {}),
      ...(fpcFunder ? { fpcFunder } : {}),
      ...(fpcBeneficiary ? { fpcBeneficiary } : {}),
      ...(fpcBeneficiarySalt ? { fpcBeneficiarySalt } : {}),
      ...(swapEscrowFactory ? { swapEscrowFactory } : {}),
    };
  }
}

export function isParameterNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ParameterNotFound';
}

export function isSecretNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ResourceNotFoundException';
}
