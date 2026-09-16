import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.string().regex(/^[0-9a-f]{40}$/);
const Evidence = z.strictObject({
  schema: z.literal(1),
  repository: z.string(),
  revision,
  workflow: z.literal('.github/workflows/deploy-backend.yml'),
  runId: z.number().int().positive(),
  runAttempt: z.number().int().positive(),
  image: z.string(),
  tag: z.string(),
  inputs: z.strictObject({
    oxideRevision: revision,
    lockfileSha256: hash,
    dockerfileSha256: hash,
    artifactsSha256: hash,
  }),
});

export async function walletAccountImage(input: {
  repository: string;
  revision: string;
  imageRepository: string;
  imageDigest: (tag: string) => Promise<string | null>;
}): Promise<string | null> {
  const api = async (endpoint: string) =>
    JSON.parse((await exec('gh', ['api', endpoint], { env: process.env, maxBuffer: 8 * 1024 * 1024 })).stdout);
  const base = `repos/${input.repository}/actions`;
  const result = await api(
    `${base}/workflows/deploy-backend.yml/runs?event=workflow_dispatch&head_sha=${input.revision}&status=success&per_page=100`,
  );
  for (const run of result.workflow_runs) {
    if (
      run.head_sha !== input.revision ||
      run.repository?.full_name !== input.repository ||
      run.head_repository?.full_name !== input.repository ||
      run.path !== '.github/workflows/deploy-backend.yml' ||
      run.event !== 'workflow_dispatch' ||
      run.status !== 'completed' ||
      run.conclusion !== 'success'
    ) {
      continue;
    }
    const name = `backend-image-account-service-${run.run_attempt}`;
    const artifacts = await api(`${base}/runs/${run.id}/artifacts?per_page=100`);
    const artifact = artifacts.artifacts.find((a: { name: string }) => a.name === name);
    if (!artifact || artifact.expired || !(Date.parse(artifact.expires_at) > Date.now())) {
      continue;
    }
    const directory = mkdtempSync(path.join(tmpdir(), 'wallet-image-evidence-'));
    let evidence: z.infer<typeof Evidence>;
    try {
      await exec(
        'gh',
        ['run', 'download', String(run.id), '--repo', input.repository, '--name', name, '--dir', directory],
        {
          env: process.env,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      evidence = Evidence.parse(JSON.parse(readFileSync(path.join(directory, 'backend-image-evidence.json'), 'utf8')));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    const tag = `account-service-${input.revision}-${run.id}-${run.run_attempt}`;
    if (
      evidence.repository !== input.repository ||
      evidence.revision !== input.revision ||
      evidence.runId !== run.id ||
      evidence.runAttempt !== run.run_attempt ||
      evidence.tag !== tag ||
      !evidence.image.startsWith(`${input.imageRepository}@sha256:`) ||
      !/^sha256:[0-9a-f]{64}$/.test(evidence.image.split('@')[1])
    ) {
      throw new Error('The account API producer evidence does not match its workflow and source.');
    }
    const digest = await input.imageDigest(tag);
    if (digest === null) {
      continue;
    }
    if (evidence.image !== `${input.imageRepository}@${digest}`) {
      throw new Error('The account API image digest does not match its producer evidence.');
    }
    return evidence.image;
  }
  return null;
}
