import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import { type DeploymentEnv, isParameterNotFound, isSecretNotFound } from './state.js';

/**
 * SSM-backed state for the deployment-env-level deploy (the shared, version-independent layer), the sibling
 * of {@link VersionState}. Everything lives under `/oxide/<deployment-env>/shared/*` (params) and
 * `oxide/<deployment-env>/*` (secrets). The deployment env deploy OWNS the contract-address handles it writes
 * here; the infra bootstrap owns the host/ECR/CloudFront handles it reads.
 */

/** Canonical ERC-4337 v0.8 EntryPoint */
export const CANONICAL_ENTRY_POINT_V08 = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108';

/** Sentinel non-zero pool the resolver-operator record is signed up with before any version re-points it. */
export const PLACEHOLDER_DEPOSIT_POOL = '0x0000000000000000000000000000000000000001';

/** Sentinel non-zero L2 address the resolver-operator record is signed up with; each version cutover sets the real
 * one. */
export const PLACEHOLDER_RESOLVER_OPERATOR_L2_ADDRESS =
  '0x0000000000000000000000000000000000000000000000000000000000000001';

/** The EIP-3668 CCIP gateway URL template the resolver module hands back verbatim, derived from the resolver
 * service's public base URL. The gateway serves `GET /{sender}/{data}.json`. */
export function ccipGatewayUrl(base: string): string {
  return `${base.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

const DEFAULT_REGION = 'us-east-1';

/** The deployment-env-level contract addresses the deployment env deploy writes, read back by the publish
 * + resolver steps. */
export interface DeploymentEnvContracts {
  /** Permanent name store and pointer root every other contract and client pins. */
  nameRegistry: string;
  /** Replaceable per-user metadata store the NameRegistry currently points at. */
  accountMetadataRegistry: string;
  /** The registration policy contract blessed by the NameRegistry via `updateRegistrationController`. Optional:
   *  deployment envs deployed before the payment-policy split won't have it until re-deployed. */
  registrationController?: string;
  /** The name portal the RegistrationController notifies through. Optional: deployment envs deployed before it
   *  existed won't have it until re-deployed. */
  namePortal?: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  depositFeeStore: string;
  entryPoint: string;
  /** Permanent CREATE2 deployer every SIPA address commits to. */
  sipaFactory: string;
  /** Latest CCIP resolution module (`NameRegistry.resolver`). */
  sipaResolver: string;
  /** Linked library (resolver verifier → ZKTranscriptLib), recorded so source verification can pass
   *  `--libraries`. Optional: deployment envs deployed before this was captured won't have it until re-deployed
   *  (or backfilled). */
  zkTranscriptLib?: string;
}

/**
 * A deployment env has some contracts recorded but not the full set the current contract topology requires (most
 * often one recorded before `shared/sipa-resolver` existed). Reporting it as "never deployed" would let the contracts
 * step redeploy the whole stack at fresh addresses and overwrite the recorded ones, so the read fails loudly and
 * carries what is present for the operator to keep.
 */
export class DeploymentEnvContractsOutdatedError extends Error {
  constructor(
    readonly deploymentEnv: string,
    readonly missing: readonly string[],
    readonly present: Readonly<Record<string, string>>,
  ) {
    super(
      `deployment env '${deploymentEnv}' has contracts recorded but is missing ${missing.join(', ')}. ` +
        'It was deployed against an older contract topology, so redeploying it would abandon its live ' +
        'contracts rather than complete them: migrate it deliberately, or pass --force-contracts to ' +
        '01-contracts to accept a full redeploy at fresh addresses.',
    );
    this.name = 'DeploymentEnvContractsOutdatedError';
  }
}

export class DeploymentEnvState {
  readonly deploymentEnv: DeploymentEnv;
  private readonly ssm: SSMClient;
  private readonly secrets: SecretsManagerClient;

  constructor(deploymentEnv: DeploymentEnv, ssm: SSMClient, secrets: SecretsManagerClient) {
    this.deploymentEnv = deploymentEnv;
    this.ssm = ssm;
    this.secrets = secrets;
  }

  static forDeploymentEnv(deploymentEnv: DeploymentEnv, profile?: string): DeploymentEnvState {
    const credentials = cliCredentialProvider(profile);
    return new DeploymentEnvState(
      deploymentEnv,
      new SSMClient({ region: DEFAULT_REGION, credentials }),
      new SecretsManagerClient({ region: DEFAULT_REGION, credentials }),
    );
  }

  // ── param-name helpers ──────────────────────────────────────────────────────

  private sharedParam(key: string): string {
    return `/oxide/${this.deploymentEnv}/shared/${key}`;
  }
  private l1Param(key: string): string {
    return `/oxide/${this.deploymentEnv}/l1/${key}`;
  }
  private secretId(key: string): string {
    return `oxide/${this.deploymentEnv}/${key}`;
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

  private async getRequiredShared(name: string): Promise<string> {
    const value = await this.getOptional(name);
    if (!value) {
      throw new Error(`missing shared handle ${name} — run the infra account bootstrap first.`);
    }
    return value;
  }

  private put(name: string, value: string): Promise<unknown> {
    return this.ssm.send(new PutParameterCommand({ Name: name, Value: value, Type: 'String', Overwrite: true }));
  }

  private async getSecret(id: string): Promise<string | undefined> {
    try {
      const res = await this.secrets.send(new GetSecretValueCommand({ SecretId: id }));
      return res.SecretString ?? undefined;
    } catch (err: unknown) {
      if (isSecretNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  // ── shared infra handles (read-only here; written by infra bootstrap) ─────────

  chainId(): Promise<string> {
    return this.getRequiredShared(this.l1Param('chain-id'));
  }
  /** Shared bridge underlying, the default SIPA deposit asset the resolver watches. `token-address`
   *  is the canonical key; `test-token-address` is the legacy fallback older deployment envs still carry. */
  async token(): Promise<string> {
    const value =
      (await this.getOptional(this.l1Param('token-address'))) ??
      (await this.getOptional(this.l1Param('test-token-address')));
    if (!value) {
      throw new Error(`missing shared handle ${this.l1Param('token-address')} — run the shared L1 deploy first.`);
    }
    return value;
  }
  /** Shared L1 CertManager / NitroValidator every version's portal binds its attestation checks to. */
  certManager(): Promise<string> {
    return this.getRequiredShared(this.l1Param('cert-manager'));
  }
  nitroValidator(): Promise<string> {
    return this.getRequiredShared(this.l1Param('nitro-validator'));
  }
  /** The Aztec Registry the NamePortal resolves rollup versions through. */
  async aztecRegistry(): Promise<string> {
    const value = await this.getOptional(this.l1Param('aztec-registry'));
    if (!value) {
      throw new Error(
        `missing shared handle ${this.l1Param('aztec-registry')} — run the shared L1 deploy (infra/scripts/shared-l1.sh) ` +
          'first (or write the SSM parameter directly for an already-deployed deployment env).',
      );
    }
    return value;
  }
  ecrAccountServiceUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-account-service-uri'));
  }
  ecrResolverServiceUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-resolver-service-uri'));
  }
  ecrRelayerUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-relayer-uri'));
  }
  ecrL1ObserverUri(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('ecr/oxide-l1-observer-uri'));
  }
  svcHostLaunchTemplateId(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('svc-host/launch-template-id'));
  }
  /** Launch template for per-version relayer hosts (one small instance per deployed version). */
  relayerHostLaunchTemplateId(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('relayer-host/launch-template-id'));
  }
  /** EIP allocation id the service deploy associates to the launched host. account-service is reached
   * directly on this public IP; the resolver watcher has no inbound listener. No ALB. */
  svcHostEipAllocationId(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('svc-host/eip-allocation-id'));
  }
  /** The deployment-env manifest handles, written by the infra bootstrap. */
  deploymentEnvManifestBucket(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('deployment-env-manifest-bucket'));
  }
  deploymentEnvManifestCloudfrontId(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('deployment-env-manifest-cloudfront-id'));
  }
  deploymentEnvManifestUrl(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('deployment-env-manifest-url'));
  }
  /** Optional read of the env's OTel collector OTLP metrics URL — empty until the bootstrap deploys the collector. */
  getOtelCollectorEndpoint(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('otel/collector-endpoint'));
  }
  async l1ObserverConfig(): Promise<{
    functionName: string;
    executionRoleArn: string;
    securityGroupId: string;
    subnetIds: string;
  }> {
    const [functionName, executionRoleArn, securityGroupId, subnetIds] = await Promise.all([
      this.getRequiredShared(this.sharedParam('l1-observer/function-name')),
      this.getRequiredShared(this.sharedParam('l1-observer/execution-role-arn')),
      this.getRequiredShared(this.sharedParam('l1-observer/security-group-id')),
      this.getRequiredShared(this.sharedParam('l1-observer/subnet-ids')),
    ]);
    return { functionName, executionRoleArn, securityGroupId, subnetIds };
  }
  /** Public base URL of the elastic resolver gateway — the URL the on-chain resolver record points at. */
  resolverServiceUrl(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('resolver-service-url'));
  }
  /** Optional read of the resolver base URL — empty until the infra bootstrap has provisioned the gateway. */
  getResolverServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('resolver-service-url'));
  }
  /** Public base URL of the account service (the host's EIP). */
  accountServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('account-service-url'));
  }

  // ── elastic resolver gateway substrate (written by infra bootstrap) ───────────

  /** The deployment env's app CMK. Encrypts the gateway's Lambda environment, which its execution role is
   *  granted decrypt on. */
  kmsKeyArn(): Promise<string> {
    return this.getRequiredShared(this.sharedParam('kms-key-arn'));
  }

  /** Everything `deploy/resolver-gateway-stage.sh` needs to create or update the gateway function. */
  async resolverGatewaySubstrate(): Promise<{
    apiEndpoint: string;
    apiExecutionArn: string;
    functionName: string;
    executionRoleArn: string;
    securityGroupId: string;
    subnetIds: string;
    reservedConcurrency: string;
  }> {
    const [apiEndpoint, apiExecutionArn, functionName, executionRoleArn, securityGroupId, subnetIds, concurrency] =
      await Promise.all([
        this.getRequiredShared(this.sharedParam('resolver-gateway/api-endpoint-url')),
        this.getRequiredShared(this.sharedParam('resolver-gateway/api-execution-arn')),
        this.getRequiredShared(this.sharedParam('resolver-gateway/function-name')),
        this.getRequiredShared(this.sharedParam('resolver-gateway/execution-role-arn')),
        this.getRequiredShared(this.sharedParam('resolver-gateway/security-group-id')),
        this.getRequiredShared(this.sharedParam('resolver-gateway/subnet-ids')),
        this.getRequiredShared(this.sharedParam('resolver-gateway/reserved-concurrency')),
      ]);
    return {
      apiEndpoint,
      apiExecutionArn,
      functionName,
      executionRoleArn,
      securityGroupId,
      subnetIds,
      reservedConcurrency: concurrency,
    };
  }

  /** Names (not values) of the secrets the gateway resolves at cold start. */
  resolverGatewaySecretIds(): { privateKey: string; dbUrl: string; redisUrl: string } {
    return {
      privateKey: this.secretId('resolver-circuit-key'),
      dbUrl: this.secretId('resolver-db-url'),
      redisUrl: this.secretId('resolver-redis-url'),
    };
  }

  /** The shared SQL store URL. The watcher gets the value written into its host env; the gateway resolves it itself. */
  async resolverDbUrl(): Promise<string> {
    const id = this.secretId('resolver-db-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !value.startsWith('postgres://')) {
      throw new Error(`Secret ${id} is not a postgres:// URL — run the infra bootstrap apply for this deployment env.`);
    }
    return value;
  }

  /** The rate-limiter Redis URL. The svc-host service gets the value written into its host env; the gateway
   *  resolves it itself. */
  async resolverRedisUrl(): Promise<string> {
    const id = this.secretId('resolver-redis-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !value.startsWith('redis')) {
      throw new Error(`Secret ${id} is not a redis:// URL — run the infra bootstrap apply for this deployment env.`);
    }
    return value;
  }
  /** Optional external EOA `NameRegistry.domainOwner` is set to by the resolver signup step (on prod, the
   *  wallet account-service KMS signer). Seeded by hand under the persisted name `domain-owner-multisig` on
   *  deployment envs whose terms signer is not the hot key. */
  getConfiguredExternalDomainOwner(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('domain-owner-multisig'));
  }

  // ── ENS config (set at seed time) ─────────────────────────────────────────────

  ensDomain(): Promise<string> {
    return this.getRequired(this.sharedParam('ens-domain'));
  }
  /** Optional read of the ENS domain — empty until ENS is configured. */
  getEnsDomain(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('ens-domain'));
  }
  ensRegistry(): Promise<string> {
    return this.getRequired(this.sharedParam('ens-registry'));
  }
  getEnsNode(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('ens-node'));
  }
  setEnsNode(node: string): Promise<unknown> {
    return this.put(this.sharedParam('ens-node'), node);
  }
  /** ENS generation the deployment env's name lives in: `v1` (classic registry/NameWrapper) or `v2` (per-name registry). */
  getEnsVersion(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('ens-version'));
  }
  async writeEnsConfig(domain: string, registry: string, version?: string): Promise<void> {
    await this.put(this.sharedParam('ens-domain'), domain);
    await this.put(this.sharedParam('ens-registry'), registry);
    if (version) {
      await this.put(this.sharedParam('ens-version'), version);
    }
  }

  // ── deployment env contract addresses (read/write) ───────────────────────────────────────

  getNameRegistry(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('name-registry'));
  }
  getDepositFeeStore(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('deposit-fee-store'));
  }

  async getContracts(): Promise<DeploymentEnvContracts | undefined> {
    const [
      nameRegistry,
      accountMetadataRegistry,
      paymaster,
      accountFactory,
      resolverProofVerifier,
      depositFeeStore,
      entryPoint,
      sipaFactory,
      sipaResolver,
      zkTranscriptLib,
      registrationController,
      namePortal,
    ] = await Promise.all([
      this.getOptional(this.sharedParam('name-registry')),
      this.getOptional(this.sharedParam('account-metadata-registry')),
      this.getOptional(this.sharedParam('paymaster')),
      this.getOptional(this.sharedParam('account-factory')),
      this.getOptional(this.sharedParam('resolver-proof-verifier')),
      this.getOptional(this.sharedParam('deposit-fee-store')),
      this.getOptional(this.sharedParam('entry-point')),
      this.getOptional(this.sharedParam('sipa-factory')),
      this.getOptional(this.sharedParam('sipa-resolver')),
      this.getOptional(this.sharedParam('zk-transcript-lib')),
      this.getOptional(this.sharedParam('registration-terms')),
      this.getOptional(this.sharedParam('name-portal')),
    ]);
    const required = [
      ['name-registry', nameRegistry],
      ['account-metadata-registry', accountMetadataRegistry],
      ['paymaster', paymaster],
      ['account-factory', accountFactory],
      ['resolver-proof-verifier', resolverProofVerifier],
      ['deposit-fee-store', depositFeeStore],
      ['entry-point', entryPoint],
      ['sipa-factory', sipaFactory],
      ['sipa-resolver', sipaResolver],
    ] as const;
    const missing = required.flatMap(([key, value]) => (value ? [] : [this.sharedParam(key)]));
    if (missing.length === required.length) {
      return undefined;
    }
    if (
      !nameRegistry ||
      !accountMetadataRegistry ||
      !paymaster ||
      !accountFactory ||
      !resolverProofVerifier ||
      !depositFeeStore ||
      !entryPoint ||
      !sipaFactory ||
      !sipaResolver
    ) {
      const optional: Array<[string, string | undefined]> = [
        ['zk-transcript-lib', zkTranscriptLib],
        ['registration-terms', registrationController],
      ];
      const present = Object.fromEntries(
        [...required, ...optional].flatMap(([key, value]) => (value ? [[this.sharedParam(key), value]] : [])),
      );
      throw new DeploymentEnvContractsOutdatedError(this.deploymentEnv, missing, present);
    }
    return {
      nameRegistry,
      accountMetadataRegistry,
      paymaster,
      accountFactory,
      resolverProofVerifier,
      depositFeeStore,
      entryPoint,
      sipaFactory,
      sipaResolver,
      zkTranscriptLib,
      registrationController,
      namePortal,
    };
  }

  async writeContracts(c: DeploymentEnvContracts): Promise<void> {
    await this.put(this.sharedParam('name-registry'), c.nameRegistry);
    await this.put(this.sharedParam('account-metadata-registry'), c.accountMetadataRegistry);
    await this.put(this.sharedParam('paymaster'), c.paymaster);
    await this.put(this.sharedParam('account-factory'), c.accountFactory);
    await this.put(this.sharedParam('resolver-proof-verifier'), c.resolverProofVerifier);
    await this.put(this.sharedParam('deposit-fee-store'), c.depositFeeStore);
    await this.put(this.sharedParam('entry-point'), c.entryPoint);
    await this.put(this.sharedParam('sipa-factory'), c.sipaFactory);
    await this.put(this.sharedParam('sipa-resolver'), c.sipaResolver);
    if (c.zkTranscriptLib) {
      await this.put(this.sharedParam('zk-transcript-lib'), c.zkTranscriptLib);
    }
    if (c.registrationController) {
      await this.put(this.sharedParam('registration-terms'), c.registrationController);
    }
    if (c.namePortal) {
      await this.put(this.sharedParam('name-portal'), c.namePortal);
    }
  }

  /** Whether this env has a complete recorded contract set. Throws {@link DeploymentEnvContractsOutdatedError} on a
   *  partial one rather than reporting `false`, which a caller would read as "never deployed". */
  async hasContracts(): Promise<boolean> {
    return Boolean(await this.getContracts());
  }

  // ── secrets (Secrets Manager) ──────────────────────────────────────────────────

  domainOwnerKey(): Promise<string> {
    return this.requireHexKey('domain-owner-key');
  }
  paymasterSignerKey(): Promise<string> {
    return this.requireHexKey('paymaster-signer-key');
  }
  /** Owner key of the on-chain resolver-operator record. The secret name predates the ResolverOperator rename and
   * stays as persisted state. */
  resolverRecordOwnerKey(): Promise<string> {
    return this.requireHexKey('resolver-record-owner-key');
  }
  resolverCircuitKey(): Promise<string> {
    return this.requireHexKey('resolver-circuit-key');
  }
  bundlerKey(): Promise<string> {
    return this.requireHexKey('bundler-key');
  }

  /** The deployment env's L1 deployer key — the same `portal-deployer-key` the per-version deploy broadcasts with.
   * Owns the ENS name (sets the resolver) and broadcasts the deployment env contract deploys. */
  deployerKey(): Promise<string> {
    return this.requireHexKey('portal-deployer-key');
  }

  /** Optional Etherscan/Sepoliascan API key for source verification; absent → verification is skipped. */
  async etherscanApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.secretId('etherscan-api-key')))?.trim() || undefined;
  }

  /** Optional Pimlico API key. When present, account-service uses Pimlico for both paymaster and bundler. */
  async pimlicoApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.secretId('pimlico-api-key')))?.trim() || undefined;
  }

  /** Optional Pimlico sponsorship policy id, passed through only when the API key enables Pimlico mode. */
  async pimlicoSponsorshipPolicyId(): Promise<string | undefined> {
    return (await this.getSecret(this.secretId('pimlico-sponsorship-policy-id')))?.trim() || undefined;
  }

  /** The L1 RPC URL (embeds a provider API key); shared with the per-version deploy. */
  async l1RpcUrl(): Promise<string> {
    const id = this.secretId('l1-rpc-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !/^https?:\/\//.test(value)) {
      throw new Error(`Secret ${id} is not an http(s) URL. Seed via \`aws secretsmanager put-secret-value\`.`);
    }
    return value;
  }

  /** Optional ProverNode RPC endpoint the relayer uses to request early withdrawal proofs. */
  async proverNodeUrl(): Promise<string | undefined> {
    const id = this.secretId('prover-node-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value) {
      return undefined;
    }
    if (!/^https?:\/\//.test(value)) {
      throw new Error(`Secret ${id} is not an http(s) URL. Re-seed it.`);
    }
    return value;
  }

  private async requireHexKey(key: string): Promise<string> {
    const id = this.secretId(key);
    const value = (await this.getSecret(id))?.trim();
    if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 32-byte 0x-prefixed hex private key. Re-seed it.`);
    }
    return value;
  }
}
