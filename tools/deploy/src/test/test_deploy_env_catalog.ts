import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

interface Entry {
  kind: string; parameter?: string; parameters?: string[]; secret?: boolean;
  default?: string | string[]; stack?: string; value?: string;
}
interface Catalog { stacks: Record<string, string>; units: Record<string, Entry[]> }
interface StackManifest { secrets: Record<string, { managedBy?: string; fields?: string[] }> }

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const catalog = JSON.parse(read('infra/root/env.json')) as Catalog;
const entries = Object.values(catalog.units).flat();
const parametersOf = (entry: Entry) => entry.parameters ?? [entry.parameter ?? ''];
const parameters = new Set(entries.flatMap(parametersOf));
const terraformParameters = new Set([...read('infra/root/deploy_parameters.tf').matchAll(/^\s+([A-Z][A-Z0-9_]*)\s*=/gm)]
  .map(match => match[1]!));
const defaultsOf = (entry: Entry) => entry.default === undefined ? [] : [entry.default].flat();
const byName = new Map(entries.flatMap(entry => parametersOf(entry).map(name => [name, entry])));
const kinds = new Set(['input', 'ethereum-key', 'ethereum-keystore', 'aztec-key', 'aztec-field',
  'aztec-initializerless-account', 'aztec-schnorr-account', 'db-credential']);

const workflowDirectory = path.join(root, '.github/workflows');
const workflows = readdirSync(workflowDirectory).map(file => ({
  file, text: readFileSync(path.join(workflowDirectory, file), 'utf8'),
}));
// Join folded `run: >-` blocks and backslash continuations so each command is on one line.
function commands(text: string): string[] {
  const lines: string[] = [];
  let folded: { indent: number } | undefined;
  for (const line of text.split('\n')) {
    const indent = line.length - line.trimStart().length;
    if (folded && line.trim() && indent > folded.indent) {
      lines[lines.length - 1] += ` ${line.trim()}`;
      continue;
    }
    folded = /^\s*(?:- )?run: >-\s*$/.test(line) ? { indent } : undefined;
    lines.push(line);
  }
  return lines.join('\n').replace(/\s*\\\n\s*/g, ' ').split('\n');
}
// Workflow requests from `load_env.mjs --github-env ...` and `load_deploy_env.sh ...`.
const loaded = workflows.flatMap(({ file, text }) => commands(text).flatMap(line =>
  [...line.matchAll(/(?:load_env\.mjs --github-env|load_deploy_env\.sh)((?:\s+(?:[A-Z][A-Z0-9_]*=)?[A-Z][A-Z0-9_]*(?=\s|$))+)/g)]
    .flatMap(match => (match[1] ?? '').trim().split(/\s+/)
      .map(mapping => ({ file, name: mapping.split('=').at(-1) ?? '' })))));

test('catalog entries are well formed', () => {
  assert.deepEqual(Object.keys(catalog.units), ['environment', 'bridge', 'fleet', 'relayer', 'name-stack', 'deployment']);
  assert.equal(parameters.size, entries.flatMap(parametersOf).length, 'duplicate parameter names');
  for (const [unit, unitEntries] of Object.entries(catalog.units)) for (const entry of unitEntries) {
    const label = parametersOf(entry).join(', ');
    assert.ok(kinds.has(entry.kind), `${label}: unknown kind ${entry.kind}`);
    for (const name of parametersOf(entry)) assert.match(name, /^[A-Z][A-Z0-9_]*$/, `${label}: ${name}`);
    if (entry.default !== undefined) {
      assert.equal(Array.isArray(entry.default), Boolean(entry.parameters), `${label}: default has another shape`);
      assert.equal(defaultsOf(entry).length, parametersOf(entry).length, `${label}: default has another shape`);
      for (const name of defaultsOf(entry)) {
        const target = byName.get(name);
        assert.ok(target, `${label}: default ${name} does not exist`);
        assert.equal(Boolean(target.secret), Boolean(entry.secret), `${label}: default ${name} differs in secrecy`);
      }
    }
    if (entry.stack) {
      assert.ok(entry.stack in catalog.stacks, `${label}: unknown stack kind ${entry.stack}`);
      assert.equal(entry.stack, unit, `${label}: stack kind differs from its unit group`);
    }
    assert.ok(!Object.hasOwn(entry, 'output'), `${label}: Terraform output mapping belongs in .tf`);
    assert.ok(!(entry.secret && entry.value), `${label}: a secret must not have a committed value`);
  }
});

test('Terraform-owned settings stay out of the seeding catalog', () => {
  assert.ok(terraformParameters.size > 0);
  for (const name of terraformParameters) assert.ok(!parameters.has(name), `${name} is also in env.json`);
});

test('environment facts are stored separately from the shared input catalog', () => {
  assert.equal(Object.hasOwn(catalog, 'environments'), false);
  const files = readdirSync(path.join(root, 'deployments/environments')).filter(file => file.endsWith('.json'));
  assert.ok(files.includes('dev.json'));
  for (const file of files) {
    assert.match(file, /^[a-z][a-z0-9-]*\.json$/);
    const facts = JSON.parse(read(`deployments/environments/${file}`));
    for (const field of ['accountId', 'region', 'profile', 'rootStateBucket', 'rootStateKey',
      'hostedZoneId', 'domain']) assert.equal(typeof facts[field], 'string', `${file}: ${field}`);
    assert.equal(typeof facts.chain, 'object', `${file}: chain`);
  }
});

test('every runtime secret has a catalog input or a workflow mapping from a shared input', () => {
  const checkSource = (name: string, workflowFile: string) => {
    if (parameters.has(name)) return;
    const source = /^(?:REGISTRAR|RELAYER|RESOLVER)_(L1_RPC_URL|AZTEC_NODE_URL|AZTEC_NODE_API_KEY)$/.exec(name)?.[1];
    assert.ok(source && parameters.has(source), `${name} has no shared catalog source`);
    const workflow = workflows.find(item => item.file === workflowFile);
    assert.ok(workflow?.text.includes(`${name}=${source}`), `${workflowFile} does not map ${source} to ${name}`);
  };
  for (const stack of ['relayer', 'resolver']) {
    const manifest = JSON.parse(read(`infra/${stack}/env.json`)) as StackManifest;
    for (const [name, secret] of Object.entries(manifest.secrets)) {
      if ((secret.managedBy ?? 'seed') !== 'seed') continue;
      checkSource(name, stack === 'relayer' ? 'relayer-deploy.yml' : 'name-stack-deploy.yml');
    }
  }
  // The registrar's one JSON secret is assembled from REGISTRAR_<field> inputs.
  const tee = JSON.parse(read('infra/tee/env.json')) as StackManifest;
  for (const field of tee.secrets.TEE_REGISTRAR_FUNDED_KEYS?.fields ?? []) {
    checkSource(`REGISTRAR_${field}`, 'tee-infra.yml');
  }
});

test('workflows read only approved GitHub variables and load known SSM names', () => {
  const deploymentWorkflows = workflows.filter(({ file, text }) =>
    file === 'deploy-oxide.yml' || text.includes('aws-actions/configure-aws-credentials'));
  assert.ok(deploymentWorkflows.length > 0, 'no deployment workflows found');
  for (const { file, text } of deploymentWorkflows) {
    const allowed = new Set(['vars.AWS_DEPLOYMENT_ROLE_ARN']);
    if (file === 'deploy-oxide.yml') {
      allowed.add('vars.AWS_REGION');
      allowed.add('vars.OXIDE_RELEASE_LABEL');
      allowed.add('vars.OXIDE_ENTRY_REVIEW_GATE');
      allowed.add('vars.OXIDE_PCR0_REVIEW_GATE');
    }
    const references = [...text.matchAll(/\$\{\{\s*(vars|secrets)\.([A-Za-z0-9_]+)/g)].map(match => `${match[1]}.${match[2]}`);
    for (const reference of references) {
      assert.ok(allowed.has(reference), `${file} reads ${reference}`);
    }
  }
  assert.ok(loaded.length > 0, 'no workflow loads deployment inputs');
  for (const { file, name } of loaded) {
    assert.ok(parameters.has(name) || terraformParameters.has(name), `${file} loads unknown SSM setting ${name}`);
  }
});

test('every catalog name is loaded somewhere or backs a default', () => {
  const used = new Set(loaded.map(({ name }) => name));
  const localCore = read('infra/root/scripts/with_deploy_env.mjs');
  for (const entry of entries) {
    for (const name of parametersOf(entry)) {
      const isDefault = entries.some(other => defaultsOf(other).includes(name));
      assert.ok(used.has(name) || isDefault || localCore.includes(`'${name}'`), `${name} is never loaded`);
    }
  }
});
