import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hex64, parseJson, record, requireValue, run, stringField } from './commands.js';
import { deployEnvironment } from './environment.js';

export type CatalogRef = { path: string; sha256: string };

const region = (): string => deployEnvironment().region;

function runS3ApiJson(region: string, args: string[]): Record<string, unknown> {
  return record(
    parseJson(
      run('aws', ['s3api', ...args, '--region', region, '--output', 'json', '--no-cli-pager']).stdout,
      'AWS response',
    ),
    'AWS response',
  );
}

const catalogPathPattern = /^[A-Za-z0-9/._-]+$/;

export function catalogPrefix(environment: string): string {
  const prefix = deployEnvironment(environment).catalogPrefix;
  requireValue(!prefix.includes('..'), 'invalid catalog prefix');
  return prefix;
}

export function catalogPath(environment: string, suffix: string): string {
  requireValue(/^[a-z0-9][A-Za-z0-9/._-]*$/.test(suffix) && !suffix.includes('..'), 'invalid catalog suffix');
  return `${catalogPrefix(environment)}${suffix}`;
}

// Object keys below an environment-relative catalog directory. Listing failures are fatal to callers.
export function listCatalogObjects(bucket: string, environment: string, prefix: string): string[] {
  const fullPrefix = catalogPath(environment, prefix);
  const environmentPrefix = catalogPrefix(environment);
  const keys: string[] = [];
  let continuation: string | undefined;
  do {
    const page = runS3ApiJson(region(), [
      'list-objects-v2', '--bucket', bucket, '--prefix', fullPrefix,
      ...(continuation ? ['--continuation-token', continuation] : []),
    ]);
    const contents = page.Contents;
    requireValue(contents === undefined || Array.isArray(contents), 'invalid S3 catalog listing');
    for (const item of (contents ?? []) as unknown[]) {
      const key = stringField(record(item, 'S3 catalog object').Key, 'S3 catalog key');
      requireValue(key.startsWith(fullPrefix), 'S3 returned an object outside the catalog prefix');
      keys.push(key.slice(environmentPrefix.length));
    }
    if (page.IsTruncated === true) {
      continuation = stringField(page.NextContinuationToken, 'S3 continuation token');
    } else {
      continuation = undefined;
    }
  } while (continuation);
  return keys;
}

export function parseCatalogRef(value: unknown, environment: string, prefix?: string): CatalogRef {
  const item = record(value, 'catalog reference');
  const objectPath = stringField(item.path, 'catalog path', catalogPathPattern);
  const sha256 = stringField(item.sha256, 'catalog SHA256', hex64);
  requireValue(objectPath.startsWith(catalogPrefix(environment)), 'catalog path has wrong environment');
  requireValue(
    !objectPath.includes('..') && (objectPath.split('/').includes(sha256) || objectPath.endsWith(`/${sha256}.json`)),
    'catalog path is not content addressed',
  );
  if (prefix) requireValue(objectPath.startsWith(catalogPath(environment, prefix)), 'catalog path has wrong component');
  return { path: objectPath, sha256 };
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function fileDigest(file: string): { hex: string; base64: string } {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let count: number;
    while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
  } finally {
    closeSync(fd);
  }
  const digest = hash.digest();
  return { hex: digest.toString('hex'), base64: digest.toString('base64') };
}

export function fileSha256(file: string): string {
  return fileDigest(file).hex;
}

export function fetchCatalogBytes(bucket: string, ref: CatalogRef): Buffer {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-catalog-'));
  const file = path.join(temporary, 'object');
  try {
    runS3ApiJson(region(), ['get-object', '--bucket', bucket, '--key', ref.path, file]);
    const bytes = readFileSync(file);
    requireValue(sha256(bytes) === ref.sha256, `catalog SHA256 mismatch: ${ref.path}`);
    return bytes;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// The JSON objects that this process read, by bucket, path and SHA-256. Bytes are here only after they had that
// SHA-256, so a later read of the same reference needs no request. Each read parses the bytes again, so two
// callers do not share one value.
const fetchedJson = new Map<string, Buffer>();

export function fetchCatalogJson(bucket: string, ref: CatalogRef): unknown {
  const key = `${bucket} ${ref.path} ${ref.sha256}`;
  let bytes = fetchedJson.get(key);
  if (!bytes) fetchedJson.set(key, (bytes = fetchCatalogBytes(bucket, ref)));
  return parseJson(bytes, ref.path);
}

export function publishCatalogBytes(
  bucket: string,
  keyPrefix: string,
  bytes: Buffer,
  filename: (digest: string) => string,
): CatalogRef {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-catalog-'));
  const file = path.join(temporary, 'object');
  try {
    writeFileSync(file, bytes);
    return publishCatalogFile(bucket, keyPrefix, file, filename);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// The reference of the object below `keyPrefix` that has this SHA-256.
function objectRef(keyPrefix: string, digest: string, filename: (digest: string) => string): CatalogRef {
  return parseCatalogRef({ path: `${keyPrefix}/${filename(digest)}`, sha256: digest }, deployEnvironment().name);
}

// The reference that publishCatalogBytes gives for these bytes. This makes no request.
export function catalogBytesRef(keyPrefix: string, bytes: Buffer, filename: (digest: string) => string): CatalogRef {
  return objectRef(keyPrefix, sha256(bytes), filename);
}

export function publishCatalogFile(
  bucket: string,
  keyPrefix: string,
  file: string,
  filename: (digest: string) => string,
): CatalogRef {
  const digest = fileDigest(file);
  const ref = objectRef(keyPrefix, digest.hex, filename);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-catalog-'));
  try {
    const contentType = ref.path.endsWith('.json') ? ['--content-type', 'application/json'] : [];
    const result = run(
      'aws',
      [
        's3api',
        'put-object',
        '--bucket',
        bucket,
        '--key',
        ref.path,
        '--body',
        file,
        ...contentType,
        '--checksum-sha256',
        digest.base64,
        '--if-none-match',
        '*',
        '--region',
        region(),
        '--no-cli-pager',
      ],
      { allowFailure: true },
    );
    if (result.error) throw result.error;
    if (result.status !== 0 && !/PreconditionFailed|412/.test(result.stderr)) {
      throw new Error(result.stderr.trim());
    }
    const head = runS3ApiJson(region(), [
      'head-object',
      '--bucket',
      bucket,
      '--key',
      ref.path,
      '--checksum-mode',
      'ENABLED',
    ]);
    requireValue(head.ChecksumSHA256 === digest.base64, `catalog object changed: ${ref.path}`);
    const downloaded = path.join(temporary, 'download');
    runS3ApiJson(region(), ['get-object', '--bucket', bucket, '--key', ref.path, downloaded]);
    requireValue(fileDigest(downloaded).hex === digest.hex, 'catalog publication failed');
    requireValue(fileDigest(file).hex === digest.hex, 'source file changed during publication');
    return ref;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function publishCatalogJson(bucket: string, environment: string, suffix: string, value: unknown): CatalogRef {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  return publishCatalogBytes(bucket, catalogPath(environment, suffix), bytes, digest => `${digest}.json`);
}

export type CatalogPointer = { ref: CatalogRef; etag: string };

// Reads a mutable `current.json` pointer whose reference must name an object under `prefix`.
export function readCatalogPointer(
  bucket: string,
  environment: string,
  key: string,
  prefix: string,
): CatalogPointer | undefined {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-catalog-pointer-'));
  try {
    const file = path.join(temporary, 'current.json');
    const result = run(
      'aws',
      [
        's3api',
        'get-object',
        '--bucket',
        bucket,
        '--key',
        catalogPath(environment, key),
        '--region',
        region(),
        '--output',
        'json',
        '--no-cli-pager',
        file,
      ],
      { allowFailure: true },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      requireValue(/NoSuchKey|Not Found|404/.test(result.stderr), `cannot read catalog pointer: ${result.stderr}`);
      return undefined;
    }
    const response = record(parseJson(result.stdout, 'S3 pointer response'), 'S3 pointer response');
    const ref = parseCatalogRef(parseJson(readFileSync(file), 'catalog pointer'), environment, prefix);
    return { ref, etag: stringField(response.ETag, 'pointer ETag') };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// Moves a pointer only if it still has the ETag that the caller read, or creates it if absent.
export function writeCatalogPointer(
  bucket: string,
  environment: string,
  key: string,
  ref: CatalogRef,
  previous: CatalogPointer | undefined,
): void {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-catalog-pointer-'));
  try {
    const file = path.join(temporary, 'current.json');
    writeFileSync(file, `${JSON.stringify(ref, null, 2)}\n`, { mode: 0o600 });
    run('aws', [
      's3api',
      'put-object',
      '--bucket',
      bucket,
      '--key',
      catalogPath(environment, key),
      '--body',
      file,
      '--content-type',
      'application/json',
      ...(previous ? ['--if-match', previous.etag] : ['--if-none-match', '*']),
      '--region',
      region(),
      '--no-cli-pager',
    ]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function fetchCatalogObject(args: string[]): void {
  const [referenceFile, outputFile, bucket, environment, ...extra] = args;
  requireValue(
    referenceFile && outputFile && bucket && environment && extra.length === 0,
    'usage: fetch_catalog_object REF_JSON OUTPUT_FILE BUCKET ENVIRONMENT',
  );
  const ref = parseCatalogRef(parseJson(readFileSync(referenceFile), 'catalog reference'), environment);
  writeFileSync(outputFile, fetchCatalogBytes(bucket, ref), { flag: 'wx', mode: 0o600 });
}

export function publishCatalogArtifact(args: string[]): void {
  const [file, bucket, environment, kind, name, ...extra] = args;
  requireValue(
    file && bucket && environment && kind && name && extra.length === 0,
    'usage: publish_catalog_artifact FILE BUCKET ENVIRONMENT KIND FILENAME',
  );
  requireValue(['eif', 'runtime', 'proxy'].includes(kind), 'unsupported host artifact kind');
  const expectedName = { eif: 'oxide.eif', runtime: 'host-runtime.tar.gz', proxy: 'proxy.bundle' }[kind];
  requireValue(name === expectedName, 'artifact filename differs from kind');
  const ref = publishCatalogFile(
    bucket,
    catalogPath(environment, `artifacts/host/${kind}`),
    file,
    digest => `${digest}/${name}`,
  );
  console.log(JSON.stringify(ref, null, 2));
}
