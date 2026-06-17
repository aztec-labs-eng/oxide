import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';
import { schemas } from '@aztec/foundation/schemas';

import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const VERSION_LABEL = /^[a-z][a-z0-9-]{0,30}$/;

const l1AddressSchema = EthAddress.schema;
const l2AddressSchema = AztecAddress.schema;
const versionLabelSchema = z.string().regex(VERSION_LABEL);
const rollupVersionSchema = schemas.UInt32.transform(BigInt);
const urlSchema = z.string().url();

const publicConfigSchema = z
  .object({
    version: versionLabelSchema,
    portal: l1AddressSchema,
    l2Token: l2AddressSchema,
    rollupVersion: rollupVersionSchema,
    enclaveUrl: urlSchema,
    sipaRegistry: l1AddressSchema,
    l2Publisher: l2AddressSchema,
  })
  .passthrough();

const versionRecordSchema = z
  .object({
    current: z.unknown(),
    history: z.array(z.unknown()).default([]),
  })
  .passthrough();

const registrySchema = z
  .object({
    schemaVersion: z.literal('2'),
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
  fetch?: typeof fetch;
}

/**
 * Fetch an env registry, validate the envelope, select `versions.<version>.current`, and validate
 * the selected public config contains the fields the relayer needs.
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
  return {
    sourceUrl: opts.envRegistryUrl,
    selectedVersion: opts.version,
    publicConfig: parsePublicConfig(record.current, opts.version),
    registry,
  };
}

/** Validate only the version-indexed registry envelope, leaving historical/legacy records untouched. */
export function parseRegistry(input: unknown): EnvRegistry {
  const result = registrySchema.safeParse(input);
  if (!result.success) {
    throw new Error(`env registry schema validation failed:\n${formatZodErrors(result.error)}`);
  }
  return result.data;
}

/** Validate one selected public config against the stricter relayer schema. */
export function parsePublicConfig(input: unknown, parentVersion?: string): EnvRegistryPublicConfig {
  const result = publicConfigSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`env registry public config validation failed:\n${formatZodErrors(result.error)}`);
  }
  if (parentVersion !== undefined && result.data.version !== parentVersion) {
    throw new Error(
      `env registry public config version '${result.data.version}' does not match parent version '${parentVersion}'.`,
    );
  }
  return result.data;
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
