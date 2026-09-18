import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
async function github(args: string[], input?: unknown): Promise<string> {
  if (input === undefined) {
    return (await exec('gh', args, { env: process.env, maxBuffer: 4 * 1024 * 1024 })).stdout;
  }
  const directory = mkdtempSync(path.join(tmpdir(), 'oxide-workflow-'));
  try {
    const file = path.join(directory, 'request.json');
    writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
    return (await exec('gh', [...args, '--input', file], { env: process.env, maxBuffer: 4 * 1024 * 1024 })).stdout;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function workflowRevision(repository: string, ref: string): Promise<string> {
  return JSON.parse(await github(['api', `repos/${repository}/commits/${encodeURIComponent(ref)}`])).sha;
}

export async function runPinnedWorkflow(input: {
  repository: string;
  ref: string;
  revision: string;
  workflow: 'deploy-web-wallet.yml' | 'deploy-canonical-production.yml' | 'deploy-backend.yml';
  requestId: string;
  inputs: Record<string, string>;
  pendingOperations: Set<string>;
}): Promise<void> {
  if ((await workflowRevision(input.repository, input.ref)) !== input.revision) {
    throw new Error('The workflow ref moved. Pin the new revision and save a new plan.');
  }
  const title = `${input.workflow === 'deploy-backend.yml' ? 'Backend API' : 'Web wallet'} ${input.requestId}`;
  const endpoint = `repos/${input.repository}/actions/workflows/${input.workflow}`;
  const runs = async () =>
    (
      JSON.parse(await github(['api', `${endpoint}/runs?event=workflow_dispatch&per_page=100`])).workflow_runs as {
        id: number;
        ['head_sha']: string;
        ['display_title']: string;
        status: string;
        conclusion: string | null;
      }[]
    ).filter(run => run.head_sha === input.revision && run.display_title === title);
  let run = (await runs())[0];
  const previousId = run?.status === 'completed' ? run.id : 0;
  input.pendingOperations.add(title);
  if (!run || run.status === 'completed') {
    await github(['api', '--method', 'POST', `${endpoint}/dispatches`], { ref: input.ref, inputs: input.inputs });
  }
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  while (Date.now() < deadline) {
    run = (await runs()).find(run => run.id > previousId)!;
    if (run?.status === 'completed') {
      input.pendingOperations.delete(title);
      if (run.conclusion !== 'success') {
        throw new Error(`Workflow ${run.id} ended with ${run.conclusion}. Inspect it and save a recovery plan.`);
      }
      return;
    }
    console.log(`Waiting for ${title} (${run?.id ?? 'queued'}).`);
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
  throw new Error(`Workflow ${title} is still pending. Inspect it before retrying.`);
}
