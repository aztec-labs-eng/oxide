import type { Env } from './state.js';

/**
 * Where the resolver reads its inputs and where it writes its outputs.
 *
 * The resolver — the resolver, account-service and their ENS record — is a deployable in its own right:
 * it takes protocol facts as inputs and publishes handles of its own. Every prefix it touches is therefore
 * configuration, not a constant. `input` is what oxide publishes and the resolver only reads; `resolver` is what the
 * resolver owns, its own signing keys included; `relayer` is the third deployable's space, which the resolver bootstrap writes into only until the
 * relayer gets its own tree. Every scope is per env first and per layer second, because no grant ever
 * spans two envs.
 */
export interface ResolverLayerConfig {
  input: InputScope;
  resolver: ResolverScope;
  relayer: RelayerScope;
  manifest: ManifestTarget;
  region: string;
}

/** Handles oxide publishes and the resolver only reads. No prefix carries a trailing slash. */
export interface InputScope {
  /** Shared L1 facts: chain id, bridge token, cert manager, nitro validator. */
  l1Prefix: string;
  /** Infra handles oxide publishes for the resolver — today the env-manifest bucket, distribution and URL. */
  sharedPrefix: string;
  /** Protocol secrets: the L1 RPC URL, the deployer key, the etherscan key. */
  secretPrefix: string;
}

/** Handles the resolver owns — it writes these and reads them back. */
export interface ResolverScope {
  paramPrefix: string;
  secretPrefix: string;
  /** KMS signing-key handles from the resolver's own `30-keys` stack: the record owner, the domain
   *  owner and this layer's deployer. It reads nothing out of oxide's key space. */
  keysPrefix: string;
}

/** Handles the relayer owns. It is a deployable of its own with its own key, image and lifetime, so its
 *  space is named here already — the resolver bootstrap still creates its ECR repository, and naming the
 *  parameter in the relayer's space makes that handover a move rather than a second rename. */
export interface RelayerScope {
  paramPrefix: string;
  /** The relayer's own seeded inputs — today only the ProverNode URL. Its per-version L1 signer is not
   *  here: that is an SSM SecureString, because a per-version slot cannot be declared by Terraform. */
  secretPrefix: string;
}

/** The env manifest the resolver's public URLs are published into. The bucket and its distribution
 *  come from the handles oxide publishes, or from an explicit override at the call site. */
export interface ManifestTarget {
  key: string;
}

export interface ResolverLayerConfigOverrides {
  input?: Partial<InputScope>;
  resolver?: Partial<ResolverScope>;
  relayer?: Partial<RelayerScope>;
  manifest?: Partial<ManifestTarget>;
  region?: string;
}

const DEFAULT_REGION = 'us-east-1';

/**
 * Today's layout: one account per env, and one layer per prefix inside it — `shared` for the protocol,
 * `resolver` for the resolver, `relayer` for the relayer. Overrides apply per field, so a caller that
 * moves one prefix keeps the defaults for all the others.
 */
export function resolverLayerConfigFor(env: Env, overrides: ResolverLayerConfigOverrides = {}): ResolverLayerConfig {
  return {
    input: {
      l1Prefix: overrides.input?.l1Prefix ?? `/oxide/${env}/l1`,
      sharedPrefix: overrides.input?.sharedPrefix ?? `/oxide/${env}/shared`,
      secretPrefix: overrides.input?.secretPrefix ?? `oxide/${env}`,
    },
    resolver: {
      paramPrefix: overrides.resolver?.paramPrefix ?? `/oxide/${env}/resolver`,
      secretPrefix: overrides.resolver?.secretPrefix ?? `oxide/${env}/resolver`,
      keysPrefix: overrides.resolver?.keysPrefix ?? `/oxide/${env}/resolver/keys`,
    },
    relayer: {
      paramPrefix: overrides.relayer?.paramPrefix ?? `/oxide/${env}/relayer`,
      secretPrefix: overrides.relayer?.secretPrefix ?? `oxide/${env}/relayer`,
    },
    manifest: {
      key: overrides.manifest?.key ?? `${env}.json`,
    },
    region: overrides.region ?? DEFAULT_REGION,
  };
}
