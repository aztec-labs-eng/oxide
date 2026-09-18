import { afterEach, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { walletAccountImage } from './wallet_image.js';

const originalEnv = { ...process.env };
const directories: string[] = [];
afterEach(() => {
  process.env = { ...originalEnv };
  directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});
function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'wallet-image-test-'));
  directories.push(directory);
  const repository = 'example/wallet';
  const revision = 'a'.repeat(40);
  const imageRepository = '482881544723.dkr.ecr.eu-west-2.amazonaws.com/backend';
  const digest = `sha256:${'b'.repeat(64)}`;
  const data = {
    runs: [
      {
        id: 1234,
        ['run_attempt']: 2,
        ['head_sha']: revision,
        repository: { ['full_name']: repository },
        ['head_repository']: { ['full_name']: repository },
        path: '.github/workflows/deploy-backend.yml',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'success',
      },
    ],
    artifacts: [{ name: 'backend-image-account-service-2', expired: false, ['expires_at']: '2099-01-01T00:00:00Z' }],
    evidence: {
      schema: 1,
      repository,
      revision,
      workflow: '.github/workflows/deploy-backend.yml',
      runId: 1234,
      runAttempt: 2,
      image: `${imageRepository}@${digest}`,
      tag: `account-service-${revision}-1234-2`,
      inputs: {
        oxideRevision: 'c'.repeat(40),
        lockfileSha256: 'd'.repeat(64),
        dockerfileSha256: 'e'.repeat(64),
        artifactsSha256: 'f'.repeat(64),
      },
    },
  };
  process.env.PATH = `${directory}:${process.env.PATH}`;
  process.env.IMAGE_EVIDENCE_FIXTURE = directory;
  writeFileSync(
    path.join(directory, 'gh'),
    `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2), data=JSON.parse(fs.readFileSync(path.join(process.env.IMAGE_EVIDENCE_FIXTURE,'data.json')));
if(args[0]==='run') fs.writeFileSync(path.join(args[args.indexOf('--dir')+1],'backend-image-evidence.json'),JSON.stringify(data.evidence));
else if(args[1].includes('/artifacts?')) console.log(JSON.stringify({artifacts:data.artifacts}));
else console.log(JSON.stringify({workflow_runs:data.runs}));
`,
    { mode: 0o700 },
  );
  const calls: string[] = [];
  let observedDigest: string | null = digest;
  return {
    data,
    calls,
    digest: (value: string | null) => (observedDigest = value),
    read: () => {
      writeFileSync(path.join(directory, 'data.json'), JSON.stringify(data));
      return walletAccountImage({
        repository,
        revision,
        imageRepository,
        imageDigest: tag => {
          calls.push(tag);
          return Promise.resolve(observedDigest);
        },
      });
    },
  };
}

test('only reuses the image named by matching successful workflow evidence', async () => {
  const f = fixture();
  expect(await f.read()).toBe(f.data.evidence.image);
  expect(f.calls).toEqual([f.data.evidence.tag]);
});
for (const missing of ['run', 'artifact', 'expired', 'expiry-time', 'image']) {
  test(`requires a new producer run when ${missing} is missing or expired`, async () => {
    const f = fixture();
    if (missing === 'run') {
      f.data.runs = [];
    }
    if (missing === 'artifact') {
      f.data.artifacts = [];
    }
    if (missing === 'expired') {
      f.data.artifacts[0].expired = true;
    }
    if (missing === 'expiry-time') {
      f.data.artifacts[0]['expires_at'] = '2000-01-01T00:00:00Z';
    }
    if (missing === 'image') {
      f.digest(null);
    }
    expect(await f.read()).toBeNull();
    if (missing !== 'image') {
      expect(f.calls).toEqual([]);
    }
  });
}
for (const changed of ['repository', 'revision', 'runId', 'runAttempt', 'tag', 'image', 'inputs'] as const) {
  test(`refuses producer evidence with different ${changed}`, async () => {
    const f = fixture();
    if (changed === 'runId' || changed === 'runAttempt') {
      f.data.evidence[changed]++;
    } else if (changed === 'inputs') {
      f.data.evidence.inputs.artifactsSha256 = '';
    } else {
      f.data.evidence[changed] = changed === 'revision' ? 'b'.repeat(40) : 'wrong';
    }
    await expect(f.read()).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });
}
test('refuses a different ECR digest even for an immutable attempt tag', async () => {
  const f = fixture();
  f.digest(`sha256:${'c'.repeat(64)}`);
  await expect(f.read()).rejects.toThrow('digest does not match');
});
for (const changed of ['repository', 'head_repository', 'head_sha', 'path', 'event', 'conclusion', 'status'] as const) {
  test(`does not accept a workflow with different ${changed}`, async () => {
    const f = fixture();
    if (changed === 'repository' || changed === 'head_repository') {
      f.data.runs[0][changed]['full_name'] = 'another/wallet';
    } else {
      f.data.runs[0][changed] = 'wrong';
    }
    expect(await f.read()).toBeNull();
    expect(f.calls).toEqual([]);
  });
}
