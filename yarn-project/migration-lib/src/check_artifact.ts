// Checks a staged source artifact the way the migration tests run it: from its own directory, with only its own tools
// on the environment. For each protocol version of the manifest, the runner must start, report the commit and
// toolchain of the manifest, and exit cleanly.
//
// Usage: node check_artifact.js <staged artifact directory>
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { ARTIFACT_MANIFEST, parseArtifactManifest, runnerSpawnArgs } from './artifact.js';
import { isSupportedVersion } from './protocol.js';
import { RunnerClient } from './runner_client.js';

const [dir] = process.argv.slice(2);
if (!dir) {
  console.error('Usage: check_artifact.js <staged artifact directory>');
  process.exit(2);
}
const root = resolve(dir);
const manifest = parseArtifactManifest(JSON.parse(await readFile(join(root, ARTIFACT_MANIFEST), 'utf8')));
for (const protocol of manifest.protocols) {
  if (!isSupportedVersion(protocol)) {
    throw new Error(`The manifest lists protocol ${protocol}, which this checker does not speak`);
  }
  // Native Aztec services put Unix sockets in the runner's temp directory, so it stays short.
  const homeDir = await mkdtemp('/tmp/oxide-artifact-check-');
  const logFile = join(homeDir, 'runner.log');
  const client = await RunnerClient.spawn(
    runnerSpawnArgs({ root, manifest }, { label: 'artifact-check', logFile, homeDir }),
    protocol,
  );
  try {
    const hello = await client.call('hello', {}, { timeoutMs: 120_000 });
    if (hello.oxideCommit !== manifest.oxideCommit || hello.aztecVersion !== manifest.aztecVersion) {
      throw new Error(
        `The runner reports ${hello.oxideCommit} on Aztec ${hello.aztecVersion}, but the manifest names ` +
          `${manifest.oxideCommit} on Aztec ${manifest.aztecVersion}`,
      );
    }
    await client.shutdown({ timeoutMs: 60_000 });
    console.log(
      `The artifact at ${root} runs in protocol ${protocol}: oxide ${hello.oxideCommit} on Aztec ${hello.aztecVersion}.`,
    );
    console.log(`It supports ${hello.migrationKinds.join(', ')} migrations and ${hello.recoveryKinds.join(', ')}.`);
    await rm(homeDir, { recursive: true, force: true });
  } catch (err) {
    await client.kill();
    console.error(`The artifact check failed in protocol ${protocol}. Runner log: ${logFile}`);
    throw err;
  }
}
