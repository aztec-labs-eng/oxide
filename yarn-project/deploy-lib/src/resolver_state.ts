import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import type { ClaimStore, FeeJuicePendingClaim } from './fee_juice.js';
import { type ResolverLayerConfig, resolverLayerConfigFor } from './resolver_layer_config.js';
import {
  type CachedL2Account,
  type Env,
  type ResolverL2AccountRole,
  isParameterAlreadyExists,
  isParameterNotFound,
  isSecretNotFound,
} from './state.js';

/**
 * SSM-backed state for the resolver — the shared, version-independent deploy in front of the protocol — and
 * the sibling of {@link VersionState}. Every path resolves through an {@link ResolverLayerConfig}, which splits
 * what oxide publishes (protocol facts, key handles, the manifest target) from what the resolver owns and
 * writes back. The default config reproduces the historic single-account `/oxide/<env>/…` layout.
 */

/** Canonical ERC-4337 v0.8 EntryPoint */
export const CANONICAL_ENTRY_POINT_V08 = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108';

/** Sentinel non-zero pool the resolver record is signed up with before any version re-points it. */
export const PLACEHOLDER_DEPOSIT_POOL = '0x0000000000000000000000000000000000000001';

/** Sentinel non-zero L2 address the resolver record is signed up with; each version cutover sets the real one. */
export const PLACEHOLDER_RESOLVER_L2_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000001';

/** The EIP-3668 CCIP gateway URL template the AccountRegistry hands back verbatim, derived from the resolver
 * service's public base URL. The gateway serves `GET /{sender}/{data}.json`. */
export function ccipGatewayUrl(base: string): string {
  return `${base.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

/** The resolver contract addresses the resolver deploy writes, read back by the publish + resolver steps. */
export interface ResolverContracts {
  accountRegistry: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  depositFeeStore: string;
  entryPoint: string;
  /** Linked libraries (AccountRegistry → SIPAFactory, resolver verifier → ZKTranscriptLib), recorded so
   *  source verification can pass `--libraries`. Optional: envs deployed before this was captured
   *  won't have them until re-deployed (or backfilled). */
  sipaFactory?: string;
  zkTranscriptLib?: string;
}

/**
 * The env's ClaimFPC block: the counterfactual FPC beneficiary and everything it was derived from. Env
 * level, not per-version — every constant ClaimFPC binds is env-level, which is why a version roll
 * reuses the beneficiary and a full resolver redeploy cannot.
 *
 * `passwordHash` is held so the address stays rederivable and is deliberately never published: it buys
 * a reader nothing and hands anyone an offline target against a 31-byte ASCII input. `saltSource`
 * records whether the salt was zkmoney's or ours, because that decides who can rotate.
 */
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

/** The host and the images the deploy last put on it — everything a restage needs without Terraform. */
export interface StagedServices {
  serviceHostInstanceId: string;
  resolverImage: string;
  /** Empty on envs that stage no ERC-4337 stack. */
  accountImage: string;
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

  // ── param-name helpers ──────────────────────────────────────────────────────

  /** A handle the resolver owns: it writes these and reads them back. */
  private resolverParam(key: string): string {
    return `${this.config.resolver.paramPrefix}/${key}`;
  }
  /** A shared L1 fact oxide publishes. */
  private l1Param(key: string): string {
    return `${this.config.input.l1Prefix}/${key}`;
  }
  /** An infra handle oxide publishes for the resolver — today only the env-manifest trio. */
  private inputSharedParam(key: string): string {
    return `${this.config.input.sharedPrefix}/${key}`;
  }
  /** A handle in the relayer's space — today only its image repository. */
  private relayerParam(key: string): string {
    return `${this.config.relayer.paramPrefix}/${key}`;
  }
  private resolverSecretId(key: string): string {
    return `${this.config.resolver.secretPrefix}/${key}`;
  }
  /** A seeded input the relayer owns, declared by its own bootstrap and read by no other tree. */
  private relayerSecretId(key: string): string {
    return `${this.config.relayer.secretPrefix}/${key}`;
  }
  private inputSecretId(key: string): string {
    return `${this.config.input.secretPrefix}/${key}`;
  }
  /** A key handle published by the resolver's own `30-keys` stack. */
  keyParam(id: string, key: string): string {
    return `${this.config.resolver.keysPrefix}/${id}/${key}`;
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

  /** `put` with the two axes the account and ledger writes need: SecureString, and refuse-if-present. */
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

  // ── infra handles (read-only here; written by a Terraform apply, not by a deploy step) ─────────
  //
  // Which side of the seam each one sits on is the helper it goes through: `l1Param`/`inputSharedParam`
  // for what oxide publishes, `resolverParam` for the resolver's own substrate.

  chainId(): Promise<string> {
    return this.getRequiredShared(this.l1Param('chain-id'));
  }
  /** Shared bridge underlying, the default SIPA deposit asset the resolver watches. `token-address`
   *  is the canonical key; `test-token-address` is the legacy fallback older envs still carry. */
  async token(): Promise<string> {
    const value =
      (await this.getOptional(this.l1Param('token-address'))) ??
      (await this.getOptional(this.l1Param('test-token-address')));
    if (!value) {
      throw new Error(`missing shared handle ${this.l1Param('token-address')} — run the shared L1 deploy first.`);
    }
    return value;
  }

  /** Full OTLP/HTTP metrics URL published by the protocol observability stack. */
  getOtelCollectorEndpoint(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('otel/collector-endpoint'));
  }
  /** Shared L1 CertManager / NitroValidator every version's portal binds its attestation checks to. */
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
  /** The relayer's image repository. The resolver bootstrap still creates it, but it is named in the
   *  relayer's own space, so the relayer tree takes it over without a rename. */
  ecrRelayerUri(): Promise<string> {
    return this.getRequiredShared(this.relayerParam('ecr/oxide-relayer-uri'));
  }
  /** The env manifest handles, written by the infra bootstrap. Oxide keeps the manifest, so the resolver
   *  reads these rather than owning them. */
  envManifestBucket(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('env-manifest-bucket'));
  }
  envManifestCloudfrontId(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('env-manifest-cloudfront-id'));
  }
  envManifestUrl(): Promise<string> {
    return this.getRequiredShared(this.inputSharedParam('env-manifest-url'));
  }
  /** Public base URL of the elastic resolver gateway — the URL the on-chain resolver record points at. */
  resolverServiceUrl(): Promise<string> {
    return this.getRequiredShared(this.resolverParam('service-url'));
  }
  /** Optional read of the resolver base URL — empty until the infra bootstrap has provisioned the gateway. */
  getResolverServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('service-url'));
  }
  /** Public base URL of the account service (the host's EIP). */
  accountServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('account-service-url'));
  }

  /** The shared SQL store URL. The watcher gets the value written into its host env; the gateway resolves it itself. */
  async resolverDbUrl(): Promise<string> {
    const id = this.resolverSecretId('db-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !value.startsWith('postgres://')) {
      throw new Error(`Secret ${id} is not a postgres:// URL — run the infra bootstrap apply for this env.`);
    }
    return value;
  }

  /** The rate-limiter Redis URL. The svc-host service gets the value written into its host env; the gateway
   *  resolves it itself. */
  async resolverRedisUrl(): Promise<string> {
    const id = this.resolverSecretId('redis-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !value.startsWith('redis')) {
      throw new Error(`Secret ${id} is not a redis:// URL — run the infra bootstrap apply for this env.`);
    }
    return value;
  }
  /** Optional EOA `AccountRegistry.domainOwner` is handed to after the resolver signup. Seeded
   *  manually on envs whose domain ownership must not stay on the hot signing EOA. It cannot be a
   *  contract: name claims are checked with `ECDSA.recover` and no EIP-1271 fallback. */
  getDomainOwnerTransferTo(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('domain-owner-transfer-to'));
  }

  /** The address the AccountRegistry's `domainOwner` was deployed with — the output half, written by the
   *  contracts step so re-runs and source verification agree on it without holding the key. Deliberately a
   *  different store from the input ({@link suppliedDomainOwner}), so recording what we deployed can never
   *  overwrite what we were handed. A later transfer moves the owner without moving this record. */
  getDomainOwner(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('domain-owner'));
  }
  writeDomainOwner(address: string): Promise<unknown> {
    return this.put(this.resolverParam('domain-owner'), address);
  }

  // ── The live version, and what is staged on the service host ────────────────
  //
  // Written by the deploy, not by Terraform. The resolver owns its own lifecycle, so it has to know
  // which version the watcher is running before it can restage the host — otherwise an `apply` re-run
  // stages the watcher with no version block, which installs it disabled and stops a live service.

  /** The version this env is live on: the one the resolver record points at and the watcher is
   *  staged against. Written by the cutover, read by `resolver apply` so a re-run reproduces it. Absent
   *  until the first cutover, which is exactly when the watcher is meant to stay disabled. */
  getLiveVersion(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('live-version'));
  }
  writeLiveVersion(version: string): Promise<unknown> {
    return this.put(this.resolverParam('live-version'), version);
  }

  /** What the last `oxide resolver apply` put on the host. The cutover restages from this rather than
   *  re-applying `infra/resolver/services`: the image tag is (env, commit), never (env, version), so an
   *  apply on a cutover either changes nothing or silently swaps the image under a go-live. */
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

  // ── ENS config (set at seed time) ─────────────────────────────────────────────

  ensDomain(): Promise<string> {
    return this.getRequired(this.resolverParam('ens-domain'));
  }
  /** Optional read of the ENS domain — empty until ENS is configured. */
  getEnsDomain(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-domain'));
  }
  ensRegistry(): Promise<string> {
    return this.getRequired(this.resolverParam('ens-registry'));
  }
  /** Optional read for `resolver seed`; the deploy path uses the required accessor above. */
  getEnsRegistry(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-registry'));
  }
  getEnsNode(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('ens-node'));
  }
  setEnsNode(node: string): Promise<unknown> {
    return this.put(this.resolverParam('ens-node'), node);
  }
  /** ENS generation the env's name lives in: `v1` (classic registry/NameWrapper) or `v2` (per-name registry). */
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

  // ── env contract addresses (read/write) ───────────────────────────────────────

  getAccountRegistry(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('account-registry'));
  }
  getDepositFeeStore(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('deposit-fee-store'));
  }

  async getContracts(): Promise<ResolverContracts | undefined> {
    const [
      accountRegistry,
      paymaster,
      accountFactory,
      resolverProofVerifier,
      depositFeeStore,
      entryPoint,
      sipaFactory,
      zkTranscriptLib,
    ] = await Promise.all([
      this.getOptional(this.resolverParam('account-registry')),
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

  // ── the ClaimFPC beneficiary block ────────────────────────────────────────────

  /** One JSON blob, so the record can never be half-written across a rotation. */
  async getClaimFpc(): Promise<ClaimFpcRecord | undefined> {
    const raw = await this.getOptional(this.resolverParam('claim-fpc'));
    return raw ? (JSON.parse(raw) as ClaimFpcRecord) : undefined;
  }

  writeClaimFpc(record: ClaimFpcRecord): Promise<unknown> {
    return this.put(this.resolverParam('claim-fpc'), JSON.stringify(record));
  }

  // ── secrets (Secrets Manager) ──────────────────────────────────────────────────

  /** The `AccountRegistry.domainOwner` address an external owner handed us — the input half, a seeded slot
   *  rather than an SSM param so that recording the deployed owner cannot clobber it. Not a secret: it sits
   *  here because it is seeded, and the profile decides whether anything reads it. */
  async suppliedDomainOwner(): Promise<string | undefined> {
    const id = this.resolverSecretId('domain-owner');
    const value = (await this.getSecret(id))?.trim();
    if (value && !/^0x[0-9a-fA-F]{40}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 20-byte 0x address. Re-seed it.`);
    }
    return value || undefined;
  }

  /** The OxideAccountFactory an external owner deployed, on profiles where oxide deploys no account
   *  abstraction. Seeded rather than derived because ClaimFPC binds the factory either way, so the
   *  beneficiary cannot exist without it. */
  async suppliedAccountFactory(): Promise<string | undefined> {
    const id = this.resolverSecretId('account-factory');
    const value = (await this.getSecret(id))?.trim();
    if (value && !/^0x[0-9a-fA-F]{40}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 20-byte 0x address. Re-seed it.`);
    }
    return value || undefined;
  }

  /** zkmoney's half of the ClaimFPC preimage, plus the salt while the constant is still theirs. An
   *  absent salt is what selects oxide's derived one, so it is read as optional rather than defaulted. */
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

  // ── KMS signing keys ────────────────────────────────────────────────────────
  //
  // The env-scoped half of the same pair `VersionState` exposes. Optional: an env whose `30-keys`
  // stack has not been applied has no such parameters, and every consumer keeps its Secrets Manager
  // path until the whole estate has moved.

  /** KMS key ARN for a manifest key id, or undefined when the resolver's `30-keys` has not been
   *  applied here. */
  signingKeyArn(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'arn'));
  }

  /** The address the key derives, published alongside the ARN. */
  signingKeyAddress(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'address'));
  }

  /** The role a signer must assume to use this key, when its manifest declares human signers. Absent for
   *  every other key, which the ambient session reaches directly. */
  signingKeySignerRoleArn(id: string): Promise<string | undefined> {
    return this.getOptional(this.keyParam(id, 'signer-role-arn'));
  }

  /** The env's L1 deployer key — the same `portal-deployer-key` the per-version deploy broadcasts with.
   * Owns the ENS name (sets the resolver) and broadcasts the env contract deploys.
   * Prefer `deployerAccount(state)`, which uses the KMS key when one is provisioned. */
  deployerKey(): Promise<string> {
    return this.requireHexKey(this.inputSecretId('portal-deployer-key'));
  }

  /** Optional Etherscan/Sepoliascan API key for source verification; absent → verification is skipped. */
  async etherscanApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.inputSecretId('etherscan-api-key')))?.trim() || undefined;
  }

  /** Optional Pimlico API key. When present, account-service uses Pimlico for both paymaster and bundler. */
  async pimlicoApiKey(): Promise<string | undefined> {
    return (await this.getSecret(this.resolverSecretId('pimlico-api-key')))?.trim() || undefined;
  }

  /** Optional Pimlico sponsorship policy id, passed through only when the API key enables Pimlico mode. */
  async pimlicoSponsorshipPolicyId(): Promise<string | undefined> {
    return (await this.getSecret(this.resolverSecretId('pimlico-sponsorship-policy-id')))?.trim() || undefined;
  }

  /** The L1 RPC URL (embeds a provider API key); shared with the per-version deploy. */
  async l1RpcUrl(): Promise<string> {
    const id = this.inputSecretId('l1-rpc-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !/^https?:\/\//.test(value)) {
      throw new Error(`Secret ${id} is not an http(s) URL. Seed via \`aws secretsmanager put-secret-value\`.`);
    }
    return value;
  }

  /** Optional ProverNode RPC endpoint the relayer uses to request early withdrawal proofs. The relayer's
   *  own slot: `steps/relayer.ts` is the only reader, so it sits in the relayer's prefix and neither the
   *  protocol's nor the resolver's deploy role is granted on it. */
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

  // ── Aztec network (env-scoped: an environment targets one Aztec node) ────────
  //
  // The rollup-version *pin* stays per-version — that is the thing that legitimately differs between two
  // releases against the same node. The node itself does not.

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

  // ── L2 SIPABroadcaster (one per rollup, not one per release) ─────────────────

  getSipaBroadcaster(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('l2-sipa-broadcaster'));
  }
  setSipaBroadcaster(address: string): Promise<void> {
    return this.putRaw(this.resolverParam('l2-sipa-broadcaster'), address);
  }

  // ── Ledger store (env-scoped sibling of VersionState's) ──────────────────────

  /** Which ledger this store owns. The environment's, so `versionLedger` cannot be built over it. */
  readonly ledgerScope = 'resolver' as const;

  getParam(key: string): Promise<string | undefined> {
    return this.getOptional(this.resolverParam(key));
  }
  putParam(key: string, value: string): Promise<void> {
    return this.putRaw(this.resolverParam(key), value);
  }
  async putParamIfAbsent(key: string, value: string): Promise<boolean> {
    try {
      await this.putRaw(this.resolverParam(key), value, false, false);
      return true;
    } catch (err: unknown) {
      if (isParameterAlreadyExists(err)) {
        return false;
      }
      throw err;
    }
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

  // ── L2 account (satisfies L2AccountStore, so ensure_l2_account drives it unchanged) ──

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
  /** Overwrite=false on both writes, so a concurrent runner loses the race loudly instead of silently. */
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

  /** The claim secret is spend authority over bridged funds until claimed, so the slot is a SecureString. */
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

  /** The resolver bridges the default amount; only a version can override its own. */
  getFeeJuiceBridgeAmount(): Promise<string | undefined> {
    return this.getOptional(this.resolverParam('fee-juice-bridge-amount'));
  }

  /** Takes a resolved secret id, because the caller knows which side of the seam its key sits on. */
  private async requireHexKey(id: string): Promise<string> {
    const value = (await this.getSecret(id))?.trim();
    if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`Secret ${id} is not a 32-byte 0x-prefixed hex private key. Re-seed it.`);
    }
    return value;
  }
}
