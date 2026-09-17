import { afterEach, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runPinnedWorkflow } from './workflow.js';

const previousEnv = { ...process.env };
const directories: string[] = [];
afterEach(() => {
  process.env = { ...previousEnv };
  directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});
function fixture(mode: string) {
  const directory = mkdtempSync(path.join(tmpdir(), 'desired-workflow-test-'));
  directories.push(directory);
  process.env.PATH = `${directory}:${process.env.PATH}`;
  process.env.WORKFLOW_TEST_DIRECTORY = directory;
  process.env.WORKFLOW_TEST_MODE = mode;
  writeFileSync(
    path.join(directory, 'gh'),
    `#!/usr/bin/env node
const fs=require('node:fs');const p=require('node:path');const dir=process.env.WORKFLOW_TEST_DIRECTORY;const mode=process.env.WORKFLOW_TEST_MODE;
const args=process.argv.slice(2);fs.appendFileSync(p.join(dir,'calls.jsonl'),JSON.stringify(args)+'\\n');
if(args.some(a=>a.includes('/commits/'))) console.log(JSON.stringify({sha:(mode==='moved'?'b':'a').repeat(40)}));
else if(args.includes('POST')) {
 const file=args[args.indexOf('--input')+1];fs.copyFileSync(file,p.join(dir,'dispatch.json'));
 if(mode==='lost') {console.error('response lost');process.exit(1);}
 fs.writeFileSync(p.join(dir,'started'),'yes');console.log('{}');
} else {
 const seen=p.join(dir,'seen');const second=fs.existsSync(seen);fs.writeFileSync(seen,'yes');
 const running=mode==='resume'&&!second;
 const show=mode==='resume'||fs.existsSync(p.join(dir,'started'));
 console.log(JSON.stringify({workflow_runs:show?[{id:12,head_sha:'a'.repeat(40),display_title:'Backend API request',status:running?'in_progress':'completed',conclusion:mode==='failed'?'failure':'success'}]:[]}));
}
`,
    { mode: 0o700 },
  );
  const input = {
    repository: 'example/wallet',
    ref: 'reviewed/branch',
    revision: 'a'.repeat(40),
    workflow: 'deploy-backend.yml' as const,
    requestId: 'request',
    inputs: { services: 'account-service', ['build_only']: 'true' },
    pendingOperations: new Set<string>(),
  };
  return {
    input,
    calls: () =>
      readFileSync(path.join(directory, 'calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line)),
    dispatch: () => JSON.parse(readFileSync(path.join(directory, 'dispatch.json'), 'utf8')),
  };
}

test('dispatches structured inputs at the reviewed ref and waits for the matching workflow result', async () => {
  const f = fixture('new');
  await runPinnedWorkflow(f.input);
  expect(f.dispatch()).toEqual({ ref: f.input.ref, inputs: f.input.inputs });
  expect(f.input.pendingOperations.size).toBe(0);
  expect(f.calls().filter(args => args.includes('POST'))).toHaveLength(1);
});
test('a changed ref fails before dispatch', async () => {
  const f = fixture('moved');
  await expect(runPinnedWorkflow(f.input)).rejects.toThrow('ref moved');
  expect(f.calls().some(args => args.includes('POST'))).toBe(false);
});
test('resumes the matching running workflow without a second dispatch', async () => {
  const f = fixture('resume');
  await runPinnedWorkflow(f.input);
  expect(f.calls().some(args => args.includes('POST'))).toBe(false);
});
test('a failed completed workflow blocks success', async () => {
  const f = fixture('failed');
  await expect(runPinnedWorkflow(f.input)).rejects.toThrow('ended with failure');
  expect(f.input.pendingOperations.size).toBe(0);
});
test('an uncertain dispatch retains the pending operation for recovery', async () => {
  const f = fixture('lost');
  await expect(runPinnedWorkflow(f.input)).rejects.toThrow();
  expect([...f.input.pendingOperations]).toEqual(['Backend API request']);
});
