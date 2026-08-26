import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { prefixedLineWriter } from './wave_runner.js';

/**
 * The container images the build layer owns. Every entry is a function of the source alone: no
 * build-arg here may depend on an environment or a deployed contract. The one deploy-dependent
 * image — the stamped tee enclave — is not listed; its source-only prefix is pre-warmed through
 * `enclave/build.sh --base-only` and the portal layers are stamped by the enclave-fleet step.
 */
export interface ImageSpec {
  /** Local image name; the built image is tagged `oxide-<name>:<digest>`. */
  name: string;
  /** Repo-relative Dockerfile path. The build context is always the repo root. */
  dockerfile: string;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

export const IMAGES: readonly ImageSpec[] = [
  { name: 'tee-proxy', dockerfile: 'yarn-project/tee-proxy/Dockerfile' },
  { name: 'tee-router', dockerfile: 'yarn-project/tee-router/Dockerfile' },
  { name: 'tee-registrar', dockerfile: 'yarn-project/tee-registrar/Dockerfile' },
  { name: 'resolver-service', dockerfile: 'yarn-project/resolver-service/Dockerfile' },
  { name: 'account-service', dockerfile: 'yarn-project/account-service/Dockerfile' },
  { name: 'relayer', dockerfile: 'yarn-project/oxide-relayer/Dockerfile' },
];

/** The enclave reproducibility contract clamps every layer timestamp to the Unix epoch. */
export const ENCLAVE_SOURCE_DATE_EPOCH = '0';

export function localImage(name: string, digest: string): string {
  return `oxide-${name}:${digest}`;
}

export function imageExists(image: string): boolean {
  return spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0;
}

/** Mirrors deploy/util/lib.sh oxide::require_packages_token for the in-process builds. */
export function requirePackagesToken(): string {
  const fromEnv = process.env.GITHUB_PACKAGES_TOKEN;
  const gh = fromEnv ? undefined : spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' });
  const token = fromEnv ?? (gh?.status === 0 ? gh.stdout.trim() : '');
  if (!token) {
    throw new Error(
      'GITHUB_PACKAGES_TOKEN is unset and `gh auth token` gave nothing. Export a PAT with read:packages.',
    );
  }
  const preflight = spawnSync(
    'bash',
    [
      '-c',
      'source "$1"; oxide::validate_packages_token',
      'packages-preflight',
      path.join(REPO_ROOT, 'deploy/util/lib.sh'),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_PACKAGES_TOKEN: token },
    },
  );
  if (preflight.status !== 0) {
    throw new Error(preflight.stderr.trim() || 'GitHub Packages credential preflight failed.');
  }
  if (preflight.stderr.trim()) {
    process.stderr.write(preflight.stderr);
  }
  return token;
}

/** Commit-time epoch, matching what the deploy-time image builds have always used — the pre-warmed
 *  layers must hash identically to the deploy-time build's or the cache buys nothing. */
export function sourceDateEpoch(repoRoot: string): string {
  const r = spawnSync('git', ['log', '-1', '--format=%ct', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '0';
}

interface BuildTask {
  label: string;
  argv: readonly string[];
}

export interface RegistryCache {
  from?: string;
  to?: string;
}

export function parseRegistryCaches(raw: string | undefined): Record<string, RegistryCache> {
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('OXIDE_BUILD_CACHE_CONFIG must be valid JSON.');
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('OXIDE_BUILD_CACHE_CONFIG must be an object keyed by image name.');
  }
  const caches: Record<string, RegistryCache> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      throw new Error(`OXIDE_BUILD_CACHE_CONFIG.${name} must be an object.`);
    }
    const candidate = value as Record<string, unknown>;
    for (const key of Object.keys(candidate)) {
      if (key !== 'from' && key !== 'to') {
        throw new Error(`OXIDE_BUILD_CACHE_CONFIG.${name}.${key} is not supported.`);
      }
    }
    const from = candidate.from;
    const to = candidate.to;
    if (from !== undefined && (typeof from !== 'string' || !from)) {
      throw new Error(`OXIDE_BUILD_CACHE_CONFIG.${name}.from must be a non-empty string.`);
    }
    if (to !== undefined && (typeof to !== 'string' || !to)) {
      throw new Error(`OXIDE_BUILD_CACHE_CONFIG.${name}.to must be a non-empty string.`);
    }
    caches[name] = { from: from as string | undefined, to: to as string | undefined };
  }
  return caches;
}

export function dockerBuildTask(
  repoRoot: string,
  spec: ImageSpec,
  digest: string,
  epoch: string,
  cache?: RegistryCache,
): BuildTask {
  const useBuildx = Boolean(cache?.from || cache?.to);
  const command = useBuildx ? ['docker', 'buildx', 'build'] : ['docker', 'build'];
  if (useBuildx) {
    const builder = process.env.OXIDE_BUILDX_BUILDER;
    if (!builder) {
      throw new Error(`registry cache requested for ${spec.name}, but OXIDE_BUILDX_BUILDER is unset.`);
    }
    command.push('--builder', builder, '--load');
    if (cache?.from) {
      command.push('--cache-from', `type=registry,ref=${cache.from}`);
    }
    if (cache?.to) {
      command.push('--cache-to', `type=registry,ref=${cache.to},mode=max,image-manifest=true,oci-mediatypes=true`);
    }
  }
  return {
    label: spec.name,
    argv: [
      ...command,
      '--platform',
      process.env.OXIDE_IMAGE_PLATFORM ?? 'linux/amd64',
      '--provenance=false',
      '--sbom=false',
      '--secret',
      'id=github_packages_token,env=GITHUB_PACKAGES_TOKEN',
      '--build-arg',
      `SOURCE_DATE_EPOCH=${epoch}`,
      '-f',
      path.join(repoRoot, spec.dockerfile),
      '-t',
      localImage(spec.name, digest),
      repoRoot,
    ],
  };
}

function runTask(task: BuildTask, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(task.argv[0], task.argv.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = prefixedLineWriter(`[${task.label}] `);
    child.stdout.on('data', (chunk: Buffer) => out.write(chunk));
    child.stderr.on('data', (chunk: Buffer) => out.write(chunk));
    child.on('close', code => {
      out.end();
      code === 0 ? resolve() : reject(new Error(`${task.label} build failed (exit ${code}).`));
    });
  });
}

async function runPool(tasks: readonly BuildTask[], env: NodeJS.ProcessEnv, width: number): Promise<void> {
  const queue = [...tasks];
  const failures: Error[] = [];
  const worker = async (): Promise<void> => {
    for (let task = queue.shift(); task; task = queue.shift()) {
      await runTask(task, env).catch((e: Error) => failures.push(e));
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, worker));
  if (failures.length > 0) {
    throw new Error(failures.map(f => f.message).join('; '));
  }
}

/**
 * Build the selected images for one tree digest, plus the tee runtime-base cache warm. Builds run
 * concurrently, bounded by OXIDE_BUILD_IMAGE_CONCURRENCY (default 3) — the docker daemon serializes
 * enough internally that wider pools mostly add memory pressure. Already-present digest tags are
 * skipped, so re-running after a partial failure only builds what is missing.
 */
export async function buildImages(repoRoot: string, digest: string, only?: readonly string[]): Promise<void> {
  const unknown = (only ?? []).filter(n => n !== 'tee-base' && !IMAGES.some(i => i.name === n));
  if (unknown.length > 0) {
    throw new Error(
      `unknown image(s) ${unknown.join(', ')} (one of: tee-base, ${IMAGES.map(i => i.name).join(', ')}).`,
    );
  }
  const selected = IMAGES.filter(i => !only || only.includes(i.name));
  const warmBase = !only || only.includes('tee-base');

  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_PACKAGES_TOKEN: requirePackagesToken() };
  const epoch = sourceDateEpoch(repoRoot);
  const caches = parseRegistryCaches(process.env.OXIDE_BUILD_CACHE_CONFIG);

  const tasks: BuildTask[] = [];
  if (warmBase) {
    // Always runs: the warm has no digest tag to check, and a warm cache makes it near-free.
    tasks.push({ label: 'tee-base', argv: ['bash', path.join(repoRoot, 'enclave', 'build.sh'), '--base-only'] });
    env.SOURCE_DATE_EPOCH = ENCLAVE_SOURCE_DATE_EPOCH;
  }
  for (const spec of selected) {
    if (imageExists(localImage(spec.name, digest))) {
      process.stderr.write(`[${spec.name}] ${localImage(spec.name, digest)} already built — skipping.\n`);
      continue;
    }
    tasks.push(dockerBuildTask(repoRoot, spec, digest, epoch, caches[spec.name]));
  }
  if (tasks.length === 0) {
    return;
  }
  process.stderr.write(`\nBuilding ${tasks.length} image(s): ${tasks.map(t => t.label).join(', ')}\n`);
  const width = Number(process.env.OXIDE_BUILD_IMAGE_CONCURRENCY ?? 3);
  await runPool(tasks, env, Number.isFinite(width) && width > 0 ? width : 3);
}

/** The images (by digest tag) missing from the local docker daemon; the cache-only tee-base warm
 *  cannot be checked and is not reported. */
export function missingImages(digest: string): string[] {
  return IMAGES.map(i => localImage(i.name, digest)).filter(image => !imageExists(image));
}
