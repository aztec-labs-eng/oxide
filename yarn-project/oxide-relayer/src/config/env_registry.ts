import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';
import { schemas } from '@aztec/foundation/schemas';

import { readFile } from 'node:fs/promises';
import { z } from 'zod';

import { RELAYER_MODES, type RelayerMode } from '../cli/config.js';

const VERSION_LABEL = /^[a-z][a-z0-9-]{0,30}$/;

const l1AddressSchema = EthAddress.schema;
const l2AddressSchema = AztecAddress.schema;
const versionLabelSchema = z.string().regex(VERSION_LABEL);
const rollupVersionSchema = schemas.UInt32.transform(BigInt);
const urlSchema = z.string().url();

// Core deployment fields are present in every published version record; the mode-specific fields
// are optional at parse time and enforced per enabled mode by `requireModeFields`. The published
// per-version record names the L2 SIPA broadcaster `l2SipaBroadcaster`; surface it as `sipaBroadcaster`,
// the name the rest of the relayer uses.
const publicConfigSchema = z
  .object({
    version: versionLabelSchema,
    portal: l1AddressSchema,
    l2Token: l2AddressSchema,
    rollupVersion: rollupVersionSchema,
    enclaveUrl: urlSchema.optional(),
    registry: l1AddressSchema.optional(),
    l2SipaBroadcaster: l2AddressSchema.optional(),
  })
  .passthrough()
  .transform(({ l2SipaBroadcaster, ...rest }) => ({ ...rest, sipaBroadcaster: l2SipaBroadcaster }));

/**
 * Registry fields each mode needs at runtime. Withdrawals finalize through the enclave endpoint;
 * deposits discover work from the SIPA registry + SIPABroadcaster. A relayer running only one mode must
 * not be blocked on the other mode's fields, so validation is scoped to the enabled modes.
 */
const MODE_REQUIRED_FIELDS = {
  withdrawals: ['enclaveUrl'],
  deposits: ['registry', 'sipaBroadcaster'],
} as const satisfies Record<RelayerMode, readonly (keyof EnvRegistryPublicConfig)[]>;

const versionRecordSchema = z
  .object({
    current: z.unknown(),
    history: z.array(z.unknown()).default([]),
  })
  .passthrough();

// The env-shared block. Only the L1 name Registry is read here (folded into each selected version's
// config); every other shared address passes through untouched.
const sharedSchema = z.object({ registry: z.string().optional() }).passthrough();

const registrySchema = z
  .object({
    schemaVersion: z.literal('2'),
    shared: sharedSchema.optional(),
    versions: z.record(versionRecordSchema),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    for (const version of Object.keys(value.versions)) {
      if (!VERSION_LABEL.test(version)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `invalid version label '${version}'`,
          path: ['versions', version],
        });
      }
    }
  });

/** Selected public relayer config after applying relayer-required field validation. */
export type EnvRegistryPublicConfig = z.output<typeof publicConfigSchema>;

/** Env-registry envelope. Individual version records stay loose until a caller selects one. */
export type EnvRegistry = z.output<typeof registrySchema>;

/** Result of resolving a registry URL plus version selector. */
export interface ResolvedEnvRegistry {
  sourceUrl: string;
  selectedVersion: string;
  publicConfig: EnvRegistryPublicConfig;
  registry: EnvRegistry;
}

/** Inputs for env-registry resolution. Tests can inject `fetch` to avoid network access. */
export interface ResolveEnvRegistryOptions {
  envRegistryUrl: string;
  version: string;
  /** Enabled relayer modes; only their required fields are enforced. Defaults to all modes. */
  modes?: readonly RelayerMode[];
  fetch?: typeof fetch;
}

/**
 * Fetch an env registry, validate the envelope, select `versions.<version>.current`, and validate
 * the selected public config contains the fields the enabled modes need.
 */
export async function resolveEnvRegistry(opts: ResolveEnvRegistryOptions): Promise<ResolvedEnvRegistry> {
  const raw = await fetchRegistryJson(opts.envRegistryUrl, opts.fetch ?? fetch);
  const parsedJson = parseJson(raw, opts.envRegistryUrl);
  const registry = parseRegistry(parsedJson);
  const record = registry.versions[opts.version];
  if (!record) {
    throw new Error(
      `env registry ${opts.envRegistryUrl} does not contain versions.${opts.version}. ` +
        `Available versions: ${Object.keys(registry.versions).sort().join(', ') || '(none)'}.`,
    );
  }
  // The L1 name Registry is env-shared (one per env), so it lives in the `shared` block rather than
  // each version record. Fold it into the selected config so deposits-mode validation finds it.
  const current = withSharedRegistry(record.current, registry.shared?.registry);
  return {
    sourceUrl: opts.envRegistryUrl,
    selectedVersion: opts.version,
    publicConfig: parsePublicConfig(current, { modes: opts.modes, parentVersion: opts.version }),
    registry,
  };
}

/** Fold the shared L1 Registry address into a version record that doesn't carry its own. */
function withSharedRegistry(current: unknown, sharedRegistry: string | undefined): unknown {
  if (sharedRegistry === undefined || typeof current !== 'object' || current === null) {
    return current;
  }
  const obj = current as Record<string, unknown>;
  return obj.registry === undefined ? { ...obj, registry: sharedRegistry } : obj;
}

/** Validate only the version-indexed registry envelope, leaving historical/legacy records untouched. */
export function parseRegistry(input: unknown): EnvRegistry {
  const result = registrySchema.safeParse(input);
  if (!result.success) {
    throw new Error(`env registry schema validation failed:\n${formatZodErrors(result.error)}`);
  }
  return result.data;
}

/** Options for {@link parsePublicConfig}. `modes` defaults to all modes (the strictest check). */
export interface ParsePublicConfigOptions {
  modes?: readonly RelayerMode[];
  parentVersion?: string;
}

/** Validate one selected public config: the core schema plus the fields the enabled modes require. */
export function parsePublicConfig(input: unknown, opts: ParsePublicConfigOptions = {}): EnvRegistryPublicConfig {
  const result = publicConfigSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`env registry public config validation failed:\n${formatZodErrors(result.error)}`);
  }
  if (opts.parentVersion !== undefined && result.data.version !== opts.parentVersion) {
    throw new Error(
      `env registry public config version '${result.data.version}' does not match parent version '${opts.parentVersion}'.`,
    );
  }
  requireModeFields(result.data, opts.modes ?? RELAYER_MODES);
  return result.data;
}

/** Throw if any field a selected mode needs is absent from the parsed config. */
function requireModeFields(config: EnvRegistryPublicConfig, modes: readonly RelayerMode[]): void {
  const missing = new Set<string>();
  for (const mode of modes) {
    for (const field of MODE_REQUIRED_FIELDS[mode]) {
      if (config[field] === undefined) {
        missing.add(field);
      }
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `env registry public config is missing fields required by modes [${modes.join(', ')}]: ` +
        `${[...missing].sort().join(', ')}.`,
    );
  }
}

async function fetchRegistryJson(envRegistryUrl: string, fetchFn: typeof fetch): Promise<string> {
  if (envRegistryUrl.startsWith('file://')) {
    return await readFile(new URL(envRegistryUrl), 'utf8');
  }
  if (!envRegistryUrl.startsWith('http://') && !envRegistryUrl.startsWith('https://')) {
    return await readFile(envRegistryUrl, 'utf8');
  }
  const res = await fetchFn(envRegistryUrl);
  if (!res.ok) {
    throw new Error(`env registry fetch ${envRegistryUrl} returned HTTP ${res.status}`);
  }
  return await res.text();
}

function parseJson(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(`env registry ${source} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function formatZodErrors(error: z.ZodError): string {
  return error.issues.map(issue => `  - ${issue.path.join('.') || '(root)'} ${issue.message}`).join('\n');
}
