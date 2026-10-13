import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

import { cliCredentialProvider } from './credentials.js';
import type { DeploymentEnv } from './deployment_env.js';

/**
 * Reader of the deployment env's version-independent handles the ops scripts need: the L1 chain id the infra bootstrap
 * records under `/oxide/<deployment-env>/l1/*`, and the L1 RPC URL secret under `oxide/<deployment-env>/*`.
 */

/** The EIP-3668 CCIP gateway URL template the resolver module hands back verbatim, derived from the resolver
 * service's public base URL. The gateway serves `GET /{sender}/{data}.json`. */
export function ccipGatewayUrl(base: string): string {
  return `${base.replace(/\/+$/, '')}/{sender}/{data}.json`;
}

const DEFAULT_REGION = 'us-east-1';

function isParameterNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ParameterNotFound';
}

function isSecretNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ResourceNotFoundException';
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
