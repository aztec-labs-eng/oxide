/** Relayer subsystems the operator can enable from the public `run` command. */
export const RELAYER_MODES = ['deposits', 'withdrawals'] as const;
export type RelayerMode = (typeof RELAYER_MODES)[number];

/** Signer backends implemented in this scaffold. Remote signer backends can extend this union later. */
export const SIGNER_BACKENDS = ['env', 'keystore'] as const;
export type SignerBackend = (typeof SIGNER_BACKENDS)[number];

/** Resolver filtering mode for SIPA registry entries. */
export const RESOLVER_SCOPES = ['all', 'allowlist'] as const;
export type ResolverScope = (typeof RESOLVER_SCOPES)[number];

/**
 * Fully normalized runtime config for the relayer.
 *
 * Commander owns CLI/env collection; this type is the boundary the rest of the relayer should depend on.
 */
export interface RunConfig {
  envRegistryUrl: string;
  version: string;
  l1RpcUrl: string;
  aztecNodeUrl: string;
  modes: RelayerMode[];
  signer: SignerConfig;
  state: StateConfig;
  resolverScope: ResolverScope;
  resolverAllowlist: string[];
  workerId: string;
  leaseTtlMs: number;
  readOnly: boolean;
  disableSubmission: boolean;
  submissionDisabled: boolean;
}

/** Local L1 signing configuration. The signer is not loaded when `submissionDisabled` is true. */
export interface SignerConfig {
  backend: SignerBackend;
  privateKeyEnvVar: string;
  keystorePath?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
}

/** State backend selection. SQLite is the public Docker/default backend for this ticket. */
export interface StateConfig {
  backend: 'sqlite';
  sqlitePath: string;
}

/** Raw Commander option object before relayer cross-field validation is applied. */
export interface CommanderRunOptions {
  envRegistry?: string;
  version?: string;
  l1Rpc?: string;
  aztecNode?: string;
  modes?: string;
  signer?: SignerBackend;
  privateKeyEnv?: string;
  keystore?: string;
  keystorePassword?: string;
  keystorePasswordFile?: string;
  stateBackend?: string;
  state?: string;
  sqlitePath?: string;
  resolverScope?: ResolverScope;
  resolverAllowlist?: string;
  workerId?: string;
  leaseTtlMs?: number;
  readOnly?: boolean;
  disableSubmission?: boolean;
}
