import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  DeleteParameterCommand,
  DeleteParametersCommand,
  GetParameterCommand,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import type { ClaimStore, FeeJuicePendingClaim } from './fee_juice.js';
import { type ResolverLayerConfig, resolverLayerConfigFor } from './resolver_layer_config.js';
import {
  type CachedL2Account,
  type Env,
  type ResolverL2AccountRole,
  isParameterNotFound,
  isSecretNotFound,
} from './state.js';

export const CANONICAL_ENTRY_POINT_V08 = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108';

export const PLACEHOLDER_DEPOSIT_POOL = '0x0000000000000000000000000000000000000001';

export const PLACEHOLDER_RESOLVER_L2_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000001';

export function ccipGatewayUrl(base: string): string {
  return `${base.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

export interface ResolverContracts {
  accountRegistry: string;
  /** Registration payment-policy contract blessed by the registry. Optional for pre-policy deployments. */
  registrationController?: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  depositFeeStore: string;
  entryPoint: string;
  sipaFactory?: string;
  zkTranscriptLib?: string;
}

export interface ClaimFpcRecord {
  classId: string;
  passwordHash: string;
  salt: string;
  saltSource: 'seeded' | 'derived';
  beneficiary: string;
  epoch: number;
  bindingFingerprint: string;
  binding: {
    chainId: string;
    accountRegistry: string;
    accountFactory: string;
    accountFactoryImplementation: string;
    domainOwner: string;
  };
}

export interface StagedServices {
  serviceHostInstanceId: string;
  resolverImage: string;
  accountImage: string;
}

/** Durable intent written before resolver-record mutation and cleared only after liveness persists. */
export interface PendingCutover {
  version: string;
  deploymentId: string;
}

export class ResolverState {
  readonly env: Env;
  readonly config: ResolverLayerConfig;
  private readonly ssm: SSMClient;
  private readonly secrets: SecretsManagerClient;

  constructor(
    env: Env,
    ssm: SSMClient,
    secrets: SecretsManagerClient,
    config: ResolverLayerConfig = resolverLayerConfigFor(env),
  ) {
    this.env = env;
    this.ssm = ssm;
    this.secrets = secrets;
    this.config = config;
  }

  static forEnv(env: Env, opts: { profile?: string; config?: ResolverLayerConfig } = {}): ResolverState {
    const config = opts.config ?? resolverLayerConfigFor(env);
    const credentials = cliCredentialProvider(opts.profile);
    return new ResolverState(
      env,
      new SSMClient({ region: config.region, credentials }),
      new SecretsManagerClient({ region: config.region, credentials }),
      config,
    );
  }

  private resolverParam(key: string): string {
    return `${this.config.resolver.paramPrefix}/${key}`;
  }
  private l1Param(key: string): string {
    return `${this.config.input.l1Prefix}/${key}`;
  }
  private inputSharedParam(key: string): string {
    return `${this.config.input.sharedPrefix}/${key}`;
  }
  private relayerParam(key: string): string {
    return `${this.config.relayer.paramPrefix}/${key}`;
  }
  private resolverSecretId(key: string): string {
    return `${this.config.resolver.secretPrefix}/${key}`;
  }
  private relayerSecretId(key: string): string {
    return `${this.config.relayer.secretPrefix}/${key}`;
  }
  private inputSecretId(key: string): string {
    return `${this.config.input.secretPrefix}/${key}`;
  }
  keyParam(id: string, key: string): string {
    return `${this.config.resolver.keysPrefix}/${id}/${key}`;
  }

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

  private async putRaw(name: string, value: string, secure = false, overwrite = true): Promise<void> {
    await this.ssm.send(
      new PutParameterCommand({
        Name: name,
        Value: value,
        Type: secure ? 'SecureString' : 'String',
        Overwrite: overwrite,
      }),
    );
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

  chainId(): Promise<string> {
    return this.getRequiredShared(this.l1Param('chain-id'));
  }
  async token(): Promise<string> {
    const value = await this.getToken();
    if (!value) {
      throw new Error(`missing shared handle ${this.l1Param('token-address')} — run the shared L1 deploy first.`);
    }
    return value;
  }

  // Destroy reads these after earlier destroy steps have already removed them, so absent must stay absent rather than
  // become a refusal.
  getChainId(): Promise<string | undefined> {
    return this.getOptional(this.l1Param('chain-id'));
  }
  async getToken(): Promise<string | undefined> {
    return (
      (await this.getOptional(this.l1Param('token-address'))) ??
      (await this.getOptional(this.l1Param('test-token-address')))
    );
  }
  getGatewayFunctionName(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('gateway/function-name'));
  }
  getGatewaySecurityGroupId(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('gateway/security-group-id'));
  }

  getOtelCollectorEndpoint(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('otel/collector-endpoint'));
  }
  certManager(): Promise<string> {
    return this.getRequiredShared(this.l1Param('cert-manager'));
  }
  nitroValidator(): Promise<string> {
    return this.getRequiredShared(this.l1Param('nitro-validator'));
  }
  ecrAccountServiceUri(): Promise<string> {
    return this.getRequiredShared(this.resolverParam('ecr/oxide-account-service-uri'));
  }
  ecrResolverServiceUri(): Promise<string> {
    return this.getRequiredShared(this.resolverParam('ecr/oxide-resolver-service-uri'));
  }
  ecrRelayerUri(): Promise<string> {
    return this.getRequiredShared(this.relayerParam('ecr/oxide-relayer-uri'));
  }
  envManifestBucket(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('env-manifest-bucket'));
  }
  envManifestCloudfrontId(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('env-manifest-cloudfront-id'));
  }
  envManifestUrl(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('env-manifest-url'));
  }
  kmsKeyArn(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('kms-key-arn'));
  }
  resolverServiceUrl(): Promise<string> {
    return this.getRequiredShared(this.resolverParam('service-url'));
  }
  getResolverServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('service-url'));
  }
  accountServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('account-service-url'));
  }

  async resolverDbUrl(): Promise<string> {
    const id = this.resolverSecretId('db-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !value.startsWith('postgres://')) {
      throw new Error(`Secret ${id} is not a postgres:// URL — run the infra bootstrap apply for this env.`);
    }
    return value;
  }

  async resolverRedisUrl(): Promise<string> {
    const id = this.resolverSecretId('redis-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !value.startsWith('redis')) {
      throw new Error(`Secret ${id} is not a redis:// URL — run the infra bootstrap apply for this env.`);
    }
    return value;
  }
  getDomainOwnerTransferTo(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('domain-owner-transfer-to'));
  }

  getDomainOwner(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('domain-owner'));
  }
  writeDomainOwner(address: string): Promise<unknown> {
    return this.put(this.resolverParam('domain-owner'), address);
  }

  getLiveVersion(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('live-version'));
  }
  writeLiveVersion(version: string): Promise<unknown> {
    return this.put(this.resolverParam('live-version'), version);
  }
  getLiveDeploymentId(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('live-deployment-id'));
  }
  writeLiveDeploymentId(deploymentId: string): Promise<unknown> {
    return this.put(this.resolverParam('live-deployment-id'), deploymentId);
  }
  async getPendingCutover(): Promise<PendingCutover | undefined> {
    const raw = await this.getOptional(this.resolverParam('cutover-pending'));
    if (!raw) {
      return undefined;
    }
    const pending = JSON.parse(raw) as Partial<PendingCutover>;
    if (!pending.version || !pending.deploymentId) {
      throw new Error(`SSM parameter ${this.resolverParam('cutover-pending')} is missing version/deploymentId`);
    }
    return pending as PendingCutover;
  }
  writePendingCutover(pending: PendingCutover): Promise<unknown> {
    return this.put(this.resolverParam('cutover-pending'), JSON.stringify(pending));
  }
  /** Clear the watcher/cutover marker. Missing is already-clear and therefore successful. */
  async deleteLiveVersion(): Promise<boolean> {
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: this.resolverParam('live-version') }));
      return true;
    } catch (err: unknown) {
      if (isParameterNotFound(err)) {
        return false;
      }
      throw err;
    }
  }
  /** Clear the exact live deployment marker. Missing is already-clear and therefore successful. */
  async deleteLiveDeploymentId(): Promise<boolean> {
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: this.resolverParam('live-deployment-id') }));
      return true;
    } catch (err: unknown) {
      if (isParameterNotFound(err)) {
        return false;
      }
      throw err;
    }
  }
  /** Clear the in-flight cutover marker. Missing is already-clear and therefore successful. */
  async deletePendingCutover(): Promise<boolean> {
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: this.resolverParam('cutover-pending') }));
      return true;
    } catch (err: unknown) {
      if (isParameterNotFound(err)) {
        return false;
      }
      throw err;
    }
  }

  async getStagedServices(): Promise<StagedServices | undefined> {
    const [serviceHostInstanceId, resolverImage, accountImage] = await Promise.all([
      this.getOptional(this.resolverParam('staged/svc-host-instance-id')),
      this.getOptional(this.resolverParam('staged/resolver-image')),
      this.getOptional(this.resolverParam('staged/account-image')),
    ]);
    if (!serviceHostInstanceId || !resolverImage) {
      return undefined;
    }
    return { serviceHostInstanceId, resolverImage, accountImage: accountImage ?? '' };
  }

  async writeStagedServices(staged: StagedServices): Promise<void> {
    await this.put(this.resolverParam('staged/svc-host-instance-id'), staged.serviceHostInstanceId);
    await this.put(this.resolverParam('staged/resolver-image'), staged.resolverImage);
    await this.put(this.resolverParam('staged/account-image'), staged.accountImage);
  }

  /** Remove the exact operational markers written by resolver service staging. */
  async clearStagedServices(): Promise<string[]> {
    const names = [
      this.resolverParam('staged/svc-host-instance-id'),
      this.resolverParam('staged/resolver-image'),
      this.resolverParam('staged/account-image'),
    ];
    const result = await this.ssm.send(new DeleteParametersCommand({ Names: names }));
    return result.DeletedParameters ?? [];
  }

  ensDomain(): Promise<string> {
    return this.getRequired(this.resolverParam('ens-domain'));
  }
  getEnsDomain(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-domain'));
  }
  ensRegistry(): Promise<string> {
    return this.getRequired(this.resolverParam('ens-registry'));
  }
  getEnsRegistry(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-registry'));
  }
  getEnsNode(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-node'));
  }
  setEnsNode(node: string): Promise<unknown> {
    return this.put(this.resolverParam('ens-node'), node);
  }
  getEnsVersion(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-version'));
  }
  async writeEnsConfig(domain: string, registry: string, version?: string): Promise<void> {
    await this.put(this.resolverParam('ens-domain'), domain);
    await this.put(this.resolverParam('ens-registry'), registry);
    if (version) {
      await this.put(this.resolverParam('ens-version'), version);
    }
  }

  getAccountRegistry(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('account-registry'));
  }
  getDepositFeeStore(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('deposit-fee-store'));
  }

  async getContracts(): Promise<ResolverContracts | undefined> {
    const [
      accountRegistry,
      registrationController,
      paymaster,
      accountFactory,
      resolverProofVerifier,
      depositFeeStore,
      entryPoint,
      sipaFactory,
      zkTranscriptLib,
    ] = await Promise.all([
      this.getOptional(this.resolverParam('account-registry')),
      this.getOptional(this.resolverParam('registration-terms')),
      this.getOptional(this.resolverParam('paymaster')),
      this.getOptional(this.resolverParam('account-factory')),
      this.getOptional(this.resolverParam('proof-verifier')),
      this.getOptional(this.resolverParam('deposit-fee-store')),
      this.getOptional(this.resolverParam('entry-point')),
      this.getOptional(this.resolverParam('sipa-factory')),
      this.getOptional(this.resolverParam('zk-transcript-lib')),
    ]);
    if (
      !accountRegistry ||
      !paymaster ||
      !accountFactory ||
      !resolverProofVerifier ||
      !depositFeeStore ||
      !entryPoint
    ) {
      return undefined;
    }
    return {
      accountRegistry,
      registrationController,
      paymaster,
      accountFactory,
      resolverProofVerifier,
      depositFeeStore,
      entryPoint,
      sipaFactory,
      zkTranscriptLib,
    };
  }

  async writeContracts(c: ResolverContracts): Promise<void> {
    await this.put(this.resolverParam('account-registry'), c.accountRegistry);
    if (c.registrationController) {
      await this.put(this.resolverParam('registration-terms'), c.registrationController);
    }
    await this.put(this.resolverParam('paymaster'), c.paymaster);
    await this.put(this.resolverParam('account-factory'), c.accountFactory);
    await this.put(this.resolverParam('proof-verifier'), c.resolverProofVerifier);
    await this.put(this.resolverParam('deposit-fee-store'), c.depositFeeStore);
    await this.put(this.resolverParam('entry-point'), c.entryPoint);
    if (c.sipaFactory) {
      await this.put(this.resolverParam('sipa-factory'), c.sipaFactory);
    }
    if (c.zkTranscriptLib) {
      await this.put(this.resolverParam('zk-transcript-lib'), c.zkTranscriptLib);
    }
  }

  async hasContracts(): Promise<boolean> {
    return Boolean(await this.getContracts());
  }

  async getClaimFpc(): Promise<ClaimFpcRecord | undefined> {
    const raw = await this.getOptional(this.resolverParam('claim-fpc'));
    return raw ? (JSON.parse(raw) as ClaimFpcRecord) : undefined;
  }

  writeClaimFpc(record: ClaimFpcRecord): Promise<unknown> {
    return this.put(this.resolverParam('claim-fpc'), JSON.stringify(record));
  }

  async suppliedDomainOwner(): Promise<string | undefined> {
    const id = this.resolverSecretId('domain-owner');
    const value = (await this.getSecret(id))?.trim();
    if (value && !/^0x[0-9a-fA-F]{40}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 20-byte 0x address. Re-seed it.`);
    }
    return value || undefined;
  }

  async suppliedAccountFactory(): Promise<string | undefined> {
    const id = this.resolverSecretId('account-factory');
    const value = (await this.getSecret(id))?.trim();
    if (value && !/^0x[0-9a-fA-F]{40}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 20-byte 0x address. Re-seed it.`);
    }
    return value || undefined;
  }

  async claimFpcInputs(): Promise<{ classId?: string; passwordHash?: string; salt?: string }> {
    const [classId, passwordHash, salt] = await Promise.all([
      this.hexFieldSecret('claim-fpc-class-id'),
      this.hexFieldSecret('claim-fpc-password-hash'),
      this.hexFieldSecret('claim-fpc-salt'),
    ]);
    return { classId, passwordHash, salt };
  }

  private async hexFieldSecret(key: string): Promise<string | undefined> {
    const id = this.resolverSecretId(key);
    const value = (await this.getSecret(id))?.trim();
    if (value && !/^0x[0-9a-fA-F]{1,64}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 0x hex field element of at most 32 bytes. Re-seed it.`);
    }
    return value || undefined;
  }

  domainOwnerKey(): Promise<string> {
    return this.requireHexKey(this.resolverSecretId('domain-owner-key'));
  }
  paymasterSignerKey(): Promise<string> {
    return this.requireHexKey(this.resolverSecretId('paymaster-signer-key'));
  }
  resolverRecordOwnerKey(): Promise<string> {
    return this.requireHexKey(this.resolverSecretId('record-owner-key'));
  }
  resolverCircuitKey(): Promise<string> {
    return this.requireHexKey(this.resolverSecretId('circuit-key'));
  }
  bundlerKey(): Promise<string> {
    return this.requireHexKey(this.resolverSecretId('bundler-key'));
  }

  signingKeyArn(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'arn'));
  }

  signingKeyAddress(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'address'));
  }

  signingKeySignerRoleArn(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'signer-role-arn'));
  }

  deployerKey(): Promise<string> {
    return this.requireHexKey(this.inputSecretId('portal-deployer-key'));
  }

  async etherscanApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.inputSecretId('etherscan-api-key')))?.trim() || undefined;
  }

  async pimlicoApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.resolverSecretId('pimlico-api-key')))?.trim() || undefined;
  }

  async pimlicoSponsorshipPolicyId(): Promise<string | undefined> {
    return (await this.getSecret(this.resolverSecretId('pimlico-sponsorship-policy-id')))?.trim() || undefined;
  }

  async l1RpcUrl(): Promise<string> {
    const id = this.inputSecretId('l1-rpc-url');
    const value = await this.getL1RpcUrl();
    if (!value) {
      throw new Error(`Secret ${id} is not an http(s) URL. Seed via \`aws secretsmanager put-secret-value\`.`);
    }
    return value;
  }

  async getL1RpcUrl(): Promise<string | undefined> {
    const value = (await this.getSecret(this.inputSecretId('l1-rpc-url')))?.trim();
    return value && /^https?:\/\//.test(value) ? value : undefined;
  }

  async proverNodeUrl(): Promise<string | undefined> {
    const id = this.relayerSecretId('prover-node-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value) {
      return undefined;
    }
    if (!/^https?:\/\//.test(value)) {
      throw new Error(`Secret ${id} is not an http(s) URL. Re-seed it.`);
    }
    return value;
  }

  async aztecNodeUrl(): Promise<string> {
    const value = await this.getOptional(this.resolverParam('aztec-node-url'));
    if (!value) {
      throw new Error(
        `no Aztec node for '${this.env}' — set it with: oxide resolver seed --env ${this.env} --aztec-node-url <url>`,
      );
    }
    return value;
  }
  getAztecNodeUrl(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('aztec-node-url'));
  }
  writeAztecNodeUrl(url: string): Promise<void> {
    return this.putRaw(this.resolverParam('aztec-node-url'), url);
  }

  getSipaBroadcaster(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('l2-sipa-broadcaster'));
  }
  setSipaBroadcaster(address: string): Promise<void> {
    return this.putRaw(this.resolverParam('l2-sipa-broadcaster'), address);
  }

  async deleteParam(key: string): Promise<boolean> {
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: this.resolverParam(key) }));
      return true;
    } catch (err: unknown) {
      if (isParameterNotFound(err)) {
        return false;
      }
      throw err;
    }
  }

  l2AccountParam(role: ResolverL2AccountRole): string {
    return this.resolverParam(`l2-${role}-account`);
  }
  l2AccountSecretParam(role: ResolverL2AccountRole): string {
    return this.resolverParam(`l2-${role}-account-secret`);
  }
  getL2AccountAddress(role: ResolverL2AccountRole): Promise<string | undefined> {
    return this.getOptional(this.l2AccountParam(role));
  }
  async getL2AccountSecret(role: ResolverL2AccountRole): Promise<{ secret: string; salt: string } | undefined> {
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
  async writeL2Account(role: ResolverL2AccountRole, account: CachedL2Account): Promise<void> {
    await this.putRaw(this.l2AccountParam(role), account.address, false, false);
    await this.putRaw(
      this.l2AccountSecretParam(role),
      JSON.stringify({ secret: account.secret, salt: account.salt }),
      true,
      false,
    );
  }
  repinL2AccountAddress(role: ResolverL2AccountRole, address: string): Promise<void> {
    return this.putRaw(this.l2AccountParam(role), address);
  }

  claimStore(role: ResolverL2AccountRole): ClaimStore {
    const key = `${role}-fee-juice-pending-claim`;
    const param = this.resolverParam(key);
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
      set: claim => this.putRaw(param, JSON.stringify(claim), true).then(() => undefined),
      clear: async () => {
        await this.deleteParam(key);
      },
    };
  }

  getFeeJuiceBridgeAmount(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('fee-juice-bridge-amount'));
  }

  private async requireHexKey(id: string): Promise<string> {
    const value = (await this.getSecret(id))?.trim();
    if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 32-byte 0x-prefixed hex private key. Re-seed it.`);
    }
    return value;
  }
}
