import { afterEach, expect, jest, test } from '@jest/globals';
import * as childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { DesiredContext } from './context.js';
import type { SavedPlan } from './plan.js';
import { Resources } from './resources.js';

const revision = 'a'.repeat(40);
const baseline = { objects: { profile: { sha256: 'old', etag: 'before' } } };
const calls: string[] = [];
const dispatch = jest.fn(async (_input: unknown) => {});
jest.unstable_mockModule('@oxide/deploy-lib/credentials.js', () => ({
  cliCredentialProvider: () => () => Promise.resolve({ accessKeyId: 'test', secretAccessKey: 'test' }),
}));
jest.unstable_mockModule('./frontend.js', () => ({ assertFrontendCheckout: () => Promise.resolve(revision) }));
jest.unstable_mockModule('./workflow.js', () => ({
  workflowRevision: () => Promise.resolve(revision),
  runPinnedWorkflow: dispatch,
}));
jest.unstable_mockModule('node:child_process', () => ({
  ...childProcess,
  execFile: (_command: string, args: string[], _options: unknown, callback: (error: null, result: unknown) => void) => {
    const operation = args[1];
    calls.push(operation);
    const result =
      operation === 'observe'
        ? baseline
        : operation === 'inspect'
          ? { complete: false, recoverable: true, observed: { partial: true } }
          : { compatible: true };
    callback(null, { stdout: `CANONICAL_RESULT=${JSON.stringify(result)}\n` });
  },
}));
const { addCanonicalFrontend } = await import('./canonical_frontend.js');
const directories: string[] = [];
afterEach(() => {
  directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
  calls.length = 0;
  dispatch.mockClear();
});

async function fixture(production = false) {
  const directory = mkdtempSync(path.join(tmpdir(), 'canonical-plan-'));
  directories.push(directory);
  const bytes = '{}';
  writeFileSync(path.join(directory, 'profile.json'), bytes);
  const context = {
    spec: {
      zkMoney: {
        target: production ? 'canonical-production' : 'canonical-staging',
        l1RpcOverrideSha256: 'c'.repeat(64),
        accountId: '482881544723',
        url: 'https://wallet.staging.zk.money/',
        profileUrl: 'https://cdn.staging.zk.money/profiles/staging-v5.json',
        profileId: 'staging-v5',
        versionId: '0.11.0',
        storage: {},
        accountService: {},
        viewerAuthorization: {},
        domainOwnerPublicKey: '0x04',
        profileSnapshot: 'profile.json',
        profileSnapshotSha256: createHash('sha256').update(bytes).digest('hex'),
        revision,
        repository: 'wallet',
        ref: 'candidate',
        region: 'eu-west-2',
        artifacts: {},
      },
      manifest: { publicUrl: 'https://manifest.example' },
      l1: { chainId: '11155111' },
      contracts: {},
      registrationOwner: { kind: 'kms', address: '0x123' },
    },
    contracts: { nameRegistry: { address: '0x456' } },
    pendingOperations: new Set(),
  } as unknown as DesiredContext;
  const resources = new Resources();
  let ready = false;
  resources.add({
    declaration: { id: 'prerequisite', kind: 'external', operation: 'read', dependencies: [], inputs: null },
    observe: () => ({ state: null, complete: ready, delta: null }),
  });
  const options = { sourceDirectory: directory, checkout: directory, portal: '0x789', dependencies: ['prerequisite'] };
  const result = await addCanonicalFrontend(resources, context, options);
  return {
    context,
    resources,
    options,
    resource: resources.byId.get(result.id)!,
    ready: () => {
      ready = true;
    },
  };
}

test('canonical compatibility waits for dependencies and owned progress preserves the saved baseline', async () => {
  const f = await fixture();
  const compatibility = f.resources.byId.get('external/canonical-compatibility')!;
  expect((await compatibility.observe()).complete).toBe(false);
  expect(calls).not.toContain('compatibility');
  f.ready();
  expect((await compatibility.observe()).complete).toBe(true);
  expect(calls).toContain('compatibility');
  const observation = await f.resource.observe();
  expect(observation.state).toEqual(baseline);
  expect(observation.delta).toEqual(
    expect.objectContaining({ request: expect.objectContaining({ l1RpcOverrideSha256: 'c'.repeat(64) }) }),
  );
  await f.resource.apply!();
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ revision, workflow: 'deploy-web-wallet.yml' }));
});

test('a saved canonical request cannot be reused with changed desired inputs', async () => {
  const f = await fixture();
  const observation = await f.resource.observe();
  const savedPlan = {
    nodes: [{ resource: { id: f.resource.declaration.id }, baseline: observation }],
  } as unknown as SavedPlan;
  f.context.spec.zkMoney!.versionId = 'changed';
  await expect(addCanonicalFrontend(new Resources(), f.context, { ...f.options, savedPlan })).rejects.toThrow(
    'differs from its desired inputs',
  );
});

test('production plans dispatch only the production workflow with the production passkey RP', async () => {
  const f = await fixture(true);
  expect(f.resource.declaration.id).toBe('frontend/canonical-production');
  await f.resource.apply!();
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ workflow: 'deploy-canonical-production.yml' }));
  const input = dispatch.mock.calls[0][0] as { inputs: { desired_request: string } };
  expect(JSON.parse(input.inputs.desired_request)).toEqual(
    expect.objectContaining({ passkeyEnvironment: 'production', passkeyRpId: 'auth.zk.money' }),
  );
});
