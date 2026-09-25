import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import { type DeploymentEnv, isParameterNotFound, isSecretNotFound } from './state.js';

/**
 * SSM-backed reader of the deployment env's shared, version-independent state, the sibling of
 * {@link VersionState}. Everything lives under `/oxide/<deployment-env>/shared/*` (params) and
 * `oxide/<deployment-env>/*` (secrets). The infra bootstrap owns the host/ECR/CloudFront handles.
 */

/** The EIP-3668 CCIP gateway URL template the resolver module hands back verbatim, derived from the resolver
 * service's public base URL. The gateway serves `GET /{sender}/{data}.json`. */
export function ccipGatewayUrl(base: string): string {
  return `${base.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

const DEFAULT_REGION = 'us-east-1';

/** The deployment-env-level contract addresses the ops scripts read. */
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
  /** Public base URL of the account service (the host's EIP). */
  accountServiceUrl(): Promise<string | undefined> {
    return this.getOptional(this.sharedParam('account-service-url'));
  }

  // ── ENS config ────────────────────────────────────────────────────────────────

  ensDomain(): Promise<string> {
    return this.getRequired(this.sharedParam('ens-domain'));
  }

  // ── deployment env contract addresses ─────────────────────────────────────────

  async getContracts(): Promise<DeploymentEnvContracts | undefined> {
    const [
      nameRegistry,
      accountMetadataRegistry,
      paymaster,
      accountFactory,
      resolverProofVerifier,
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
      this.getOptional(this.sharedParam('entry-point')),
      this.getOptional(this.sharedParam('sipa-factory')),
      this.getOptional(this.sharedParam('sipa-resolver')),
      this.getOptional(this.sharedParam('zk-transcript-lib')),
      this.getOptional(this.sharedParam('registration-terms')),
      this.getOptional(this.sharedParam('name-portal')),
    ]);
    // sipa-factory / sipa-resolver gate too: an env recorded before the resolution split predates the current
    // contract topology.
    if (
      !nameRegistry ||
      !accountMetadataRegistry ||
      !paymaster ||
      !accountFactory ||
      !resolverProofVerifier ||
      !entryPoint ||
      !sipaFactory ||
      !sipaResolver
    ) {
      return undefined;
    }
    return {
      nameRegistry,
      accountMetadataRegistry,
      paymaster,
      accountFactory,
      resolverProofVerifier,
      entryPoint,
      sipaFactory,
      sipaResolver,
      zkTranscriptLib,
      registrationController,
      namePortal,
    };
  }

  // ── secrets (Secrets Manager) ──────────────────────────────────────────────────

  /** The L1 RPC URL (embeds a provider API key); shared with the per-version deploy. */
  async l1RpcUrl(): Promise<string> {
    const id = this.secretId('l1-rpc-url');
    const value = (await this.getSecret(id))?.trim();
    if (!value || !/^https?:\/\//.test(value)) {
      throw new Error(`Secret ${id} is not an http(s) URL. Seed via \`aws secretsmanager put-secret-value\`.`);
    }
    return value;
  }
}
