// The list of supported sources: the old deployments that every pull request migrates from. It is data, kept in the
// repo. Each source is pinned by a full commit hash and by the digest of its artifact, never by a branch name.
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

import { MIGRATION_KINDS, type MigrationKind, SUPPORTED_PROTOCOL_VERSIONS, commit, label } from './protocol.js';

export const SOURCE_LIST_SCHEMA_VERSION = 1;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'expected a sha256 digest as 64 lowercase hex characters');
const artifactFile = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.tar\.zst$/, 'expected a .tar.zst file name');

const pinnedSource = z.strictObject({
  /** A stable name for the source. Failures and logs use it. */
  id: label,
  kind: z.enum(MIGRATION_KINDS),
  /** The released commit that the artifact was built from. */
  oxideCommit: commit,
  /** The Aztec toolchain release of that commit. */
  aztecVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/, 'expected an Aztec release version'),
  /** The protocol version that the source's runner speaks. */
  protocol: z.number().int().positive(),
  /** The labels of the source's portals, one for each L1 underlying. The migration tests cover every one. */
  portals: z.array(label).min(1).max(8),
  artifact: z.strictObject({ file: artifactFile, sha256 }),
});

/**
 * A source that the migration tests stage from the checkout under test, not from a pinned artifact. The current-code
 * source uses it: the current code migrates from itself to a second copy of itself. It proves the current code's runner
 * on every pull request, before this release becomes an old release. It has no pin.
 */
const checkoutSource = z.strictObject({
  id: label,
  kind: z.enum(MIGRATION_KINDS),
  fromCheckout: z.literal(true),
  portals: z.array(label).min(1).max(8),
});

const sourceList = z.strictObject({
  schemaVersion: z.literal(SOURCE_LIST_SCHEMA_VERSION),
  /**
   * Where the artifacts are published, by file name. The digest pins each artifact, so a run can fetch it from any
   * copy of this location.
   */
  artifactBaseUrl: z.url({ protocol: /^(https?|file)$/ }),
  sources: z.array(z.record(z.string(), z.unknown())).max(64),
});

export type PinnedSource = z.infer<typeof pinnedSource> & { kind: MigrationKind };
export type CheckoutSource = z.infer<typeof checkoutSource> & { kind: MigrationKind };
export type SourceEntry = PinnedSource | CheckoutSource;

export function isFromCheckout(source: SourceEntry): source is CheckoutSource {
  return 'fromCheckout' in source;
}
export interface SourceList {
  schemaVersion: typeof SOURCE_LIST_SCHEMA_VERSION;
  artifactBaseUrl: string;
  sources: SourceEntry[];
}

function issues(error: z.ZodError, prefix: string): string {
  return error.issues
    .map(i => `${[prefix, ...i.path].filter(p => p !== '').join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

/** Parses and checks a source list. It throws on the first problem, so a bad list fails the migration tests. */
export function parseSourceList(json: unknown): SourceList {
  const parsed = sourceList.safeParse(json);
  if (!parsed.success) {
    throw new Error(`The source list is malformed: ${issues(parsed.error, '')}`);
  }
  const sources = parsed.data.sources.map((entry, index): SourceEntry => {
    // A checkout entry is marked by `fromCheckout`. Any other entry must be fully pinned.
    const schema = 'fromCheckout' in entry ? checkoutSource : pinnedSource;
    const source = schema.safeParse(entry);
    if (!source.success) {
      throw new Error(`The source list is malformed: ${issues(source.error, `sources.${index}`)}`);
    }
    return source.data as SourceEntry;
  });
  const list: SourceList = { ...parsed.data, sources };
  const seen = new Set<string>();
  for (const source of list.sources) {
    if (seen.has(source.id)) {
      throw new Error(`The source list names source ${source.id} more than once`);
    }
    seen.add(source.id);
    if (!isFromCheckout(source) && !(SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(source.protocol)) {
      throw new Error(
        `Source ${source.id} speaks protocol ${source.protocol}, but the destination speaks only ` +
          `${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}. The destination must keep every listed source's protocol.`,
      );
    }
    if (new Set(source.portals).size !== source.portals.length) {
      throw new Error(`Source ${source.id} names a portal more than once`);
    }
  }
  return list;
}

export async function readSourceList(path: string): Promise<SourceList> {
  return parseSourceList(JSON.parse(await readFile(path, 'utf8')));
}

/**
 * The sources that a run tests. With no filter, a run tests every source. A filter is for local runs, and an id that
 * the list does not have fails, so a typo never turns into a run that tests nothing.
 */
export function selectSources(list: SourceList, filter: string | undefined): SourceEntry[] {
  if (filter === undefined || filter === '') {
    return list.sources;
  }
  const ids = filter.split(',').map(id => id.trim());
  return ids.map(id => {
    const source = list.sources.find(s => s.id === id);
    if (!source) {
      throw new Error(`The source list has no source ${id}. It has: ${list.sources.map(s => s.id).join(', ')}`);
    }
    return source;
  });
}
