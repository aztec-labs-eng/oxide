// One source's runner, started from the source's pinned artifact, or staged from the checkout for the current-code
// source. The test talks to it only through the protocol of `@oxide/migration-lib`, so nothing here knows which Oxide
// or Aztec version the source runs.
import {
  ARTIFACT_MANIFEST,
  type UnpackedArtifact,
  fetchArtifact,
  parseArtifactManifest,
  runnerSpawnArgs,
  unpackArtifact,
} from '@oxide/migration-lib/artifact.js';
import type { MethodName, Params, Result } from '@oxide/migration-lib/protocol.js';
import { RunnerClient } from '@oxide/migration-lib/runner_client.js';
import { type RequiredScenario, sourceProtocol } from '@oxide/migration-lib/scenarios.js';
import { type SourceEntry, isFromCheckout } from '@oxide/migration-lib/source_list.js';

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** How long each call may take. A call that takes longer fails the run, and the runner is killed. */
const CALL_TIMEOUT_MS: Record<MethodName, number> = {
  hello: 60_000,
  start: 15 * 60_000,
  seed: 15 * 60_000,
  freeze: 2 * 60_000,
  capture: 15 * 60_000,
  detectWithdrawals: 5 * 60_000,
  buildRecovery: 10 * 60_000,
  shutdown: 2 * 60_000,
};

export interface SourceProcessOptions {
  /** Where the artifact is published: an `http(s)://` or a `file://` URL. The digest is checked either way. */
  artifactBaseUrl: string;
  /** The content-addressed cache of fetched and unpacked artifacts. */
  cacheDir: string;
  /** The runner log goes to `<logDir>/runner.log`. */
  logDir: string;
  /** The checkout under test. A source from the checkout stages its runner from here. */
  repoRoot: string;
}

export class SourceProcess {
  private constructor(
    readonly source: SourceEntry,
    readonly hello: Result<'hello'>,
    private readonly client: RunnerClient,
    private readonly homeDir: string,
  ) {}

  /**
   * Starts the runner of `source` and checks that it is the pinned build and that it can run every required
   * scenario. A runner that cannot run one fails here, before anything runs.
   */
  static async open(
    source: SourceEntry,
    required: readonly RequiredScenario[],
    opts: SourceProcessOptions,
  ): Promise<SourceProcess> {
    await mkdir(opts.logDir, { recursive: true });
    await mkdir(opts.cacheDir, { recursive: true });
    // The runner's private home and temp directory. Native Aztec services put Unix sockets in it, and a socket path must
    // stay under about 100 bytes, so it lives directly in /tmp.
    const homeDir = await mkdtemp('/tmp/oxide-runner-');
    let client: RunnerClient | undefined;
    try {
      const artifact = await SourceProcess.artifact(source, opts, homeDir);
      // The source entry sets the protocol of every request, and so the scenarios. A runner that does not speak it fails
      // the first call.
      client = await RunnerClient.spawn(
        runnerSpawnArgs(artifact, { label: source.id, logFile: join(opts.logDir, 'runner.log'), homeDir }),
        sourceProtocol(source),
      );
      const hello = await client.call('hello', {}, { timeoutMs: CALL_TIMEOUT_MS.hello });
      const expected = artifact.manifest;
      if (hello.oxideCommit !== expected.oxideCommit || hello.aztecVersion !== expected.aztecVersion) {
        throw new Error(
          `The runner reports oxide ${hello.oxideCommit} on Aztec ${hello.aztecVersion}, but it must be ` +
            `oxide ${expected.oxideCommit} on Aztec ${expected.aztecVersion}`,
        );
      }
      if (!hello.migrationKinds.includes(source.kind)) {
        throw new Error(
          `The runner cannot be an ${source.kind} source. It supports: ${hello.migrationKinds.join(', ')}`,
        );
      }
      const missing = [...new Set(required.map(s => s.recovery))].filter(kind => !hello.recoveryKinds.includes(kind));
      if (missing.length > 0) {
        throw new Error(`The runner cannot build the required recovery flows: ${missing.join(', ')}`);
      }
      return new SourceProcess(source, hello, client, homeDir);
    } catch (err) {
      await client?.kill();
      await rm(homeDir, { recursive: true, force: true });
      throw err;
    }
  }

  private static async artifact(
    source: SourceEntry,
    opts: SourceProcessOptions,
    homeDir: string,
  ): Promise<UnpackedArtifact> {
    if (isFromCheckout(source)) {
      // The current-code source stages its runner with the same script that builds release artifacts, so every pull
      // request runs the path that will publish this release as a source. Each run stages into its own home, so two
      // runs never share a staged runner.
      const root = join(homeDir, 'artifact');
      await promisify(execFile)(
        join(opts.repoRoot, 'migration/stage-source-artifact.sh'),
        ['--from-checkout', opts.repoRoot, root],
        { maxBuffer: 64 * 1024 * 1024 },
      );
      const manifest = parseArtifactManifest(JSON.parse(await readFile(join(root, ARTIFACT_MANIFEST), 'utf8')));
      return { root, manifest };
    }
    const archive = await fetchArtifact(source, { baseUrl: opts.artifactBaseUrl, cacheDir: opts.cacheDir });
    return await unpackArtifact(source, archive, { cacheDir: opts.cacheDir });
  }

  call<M extends MethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    return this.client.call(method, params, { timeoutMs: CALL_TIMEOUT_MS[method] });
  }

  /** Stops the runner and checks that it exits cleanly. */
  async close(): Promise<void> {
    try {
      await this.client.shutdown({ timeoutMs: CALL_TIMEOUT_MS.shutdown });
    } finally {
      await this.client.kill();
      await rm(this.homeDir, { recursive: true, force: true });
    }
  }
}
