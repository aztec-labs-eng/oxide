import type { Env } from './state.js';

export interface ResolverLayerConfig {
  input: InputScope;
  resolver: ResolverScope;
  relayer: RelayerScope;
  manifest: ManifestTarget;
  region: string;
}

export interface InputScope {
  l1Prefix: string;
  sharedPrefix: string;
  secretPrefix: string;
}

export interface ResolverScope {
  paramPrefix: string;
  secretPrefix: string;
  keysPrefix: string;
}

export interface RelayerScope {
  paramPrefix: string;
  secretPrefix: string;
}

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
